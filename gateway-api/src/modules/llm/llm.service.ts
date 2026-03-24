/**
 * @fileoverview Gateway de conexão com o LiteLLM via Vercel AI SDK
 * @description Provê métodos de geração para diferentes modalidades (texto, imagem, embedding)
 *   usando pools de modelos gratuitos do LiteLLM. Failover sequencial por pool.
 * @author Bryan Marvila
 * @version 5.0.0
 * @since 2026-03-22
 */
import { Injectable, HttpException, HttpStatus } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { generateText, streamText } from 'ai';
import type { StreamTextResult } from 'ai';
import { readFile } from 'fs/promises';
import * as path from 'path';
import * as yaml from 'js-yaml';

const IMAGE_INTENT_PATTERNS = [
    // Português — verbo explícito de geração + palavra de mídia
    /\b(ger[ae]|cri[ae]|fa[çc]a|produza?|desenhe?|pinte?|ilustre?|mostre?|quero|preciso|manda|envia)\b.{0,60}\b(imagem|foto|ilustra[çc][aã]o|arte|pintura|desenho|figura|wallpaper|fotografia)\b/i,
    // Português — palavra de mídia + preposição (ex: "imagem de gato", "foto de um cachorro")
    /\b(imagem|foto|ilustra[çc][aã]o|arte|pintura|desenho|fotografia)\b.{0,40}\b(de|do|da|dos|das|com|mostrando|representando)\b/i,
    // Português — pedido direto sem palavra de mídia (ex: "gera um gato", "desenha um dragão")
    /\b(desenh[ae]|pint[ae]|ilustr[ae])\b.{0,80}/i,
    // English — verb + media word
    /\b(generate|create|make|draw|paint|produce|design|render|illustrate|show me|give me|want|need|send)\b.{0,60}\b(image|photo|picture|illustration|artwork|painting|drawing|wallpaper)\b/i,
    // English — media word + preposition
    /\b(image|photo|picture|illustration|artwork)\b.{0,40}\b(of|with|showing|featuring|about)\b/i,
];

export const MODALITY_POOL: Record<string, string> = {
    text: 'free-models-text',
    image: 'free-models-image',
    embedding: 'free-models-embedding',
    audio: 'free-models-audio',
};

interface ChatOptions {
    messages: any[];
    system?: string;
    temperature?: number;
}

export interface GenerateTextResult {
    modality: 'text';
    text: string;
    metadata: { model: string; pool: string; usage: any; responseTime: string };
}

export interface GenerateImageResult {
    modality: 'image';
    images: Array<{ base64?: string; url?: string }>;
    metadata: { model: string; pool: string; responseTime: string };
}

export interface GenerateEmbeddingResult {
    modality: 'embedding';
    embeddings: number[][];
    metadata: { model: string; pool: string; usage: any; responseTime: string };
}

export interface GenerateAudioResult {
    modality: 'audio';
    audio: string;       // base64 do arquivo de áudio
    format: string;      // ex: "mp3", "wav", "opus"
    metadata: { model: string; pool: string; responseTime: string };
}

@Injectable()
export class LlmService {
    private readonly litellmProvider;
    private readonly litellmBaseURL: string;
    private readonly litellmApiKey: string;

    constructor(private readonly configService: ConfigService) {
        this.litellmBaseURL = this.configService.get<string>(
            'LITELLM_BASE_URL',
            'http://localhost:3107/v1',
        );
        this.litellmApiKey = this.configService.get<string>(
            'LITELLM_API_KEY',
            'sk-default-key',
        );

        console.log(`[LlmService] Inicializado com LiteLLM em: ${this.litellmBaseURL}`);

        this.litellmProvider = createOpenAICompatible({
            name: 'litellm',
            baseURL: this.litellmBaseURL,
            apiKey: this.litellmApiKey,
        });
    }

    /**
     * Converte uma fonte de imagem recebida pelo cliente para o formato esperado pelo AI SDK.
     * - URL string → objeto URL (ex: "https://..." → new URL("https://..."))
     * - base64 string → Buffer (ex: "data:image/png;base64,..." ou raw base64)
     * - Outros (Buffer, URL object) → passado sem alteração
     */
    private resolveImageSource(image: any): URL | Buffer | Uint8Array {
        if (typeof image === 'string') {
            // data URI: "data:image/png;base64,<base64data>"
            if (image.startsWith('data:')) {
                const base64 = image.split(',')[1];
                return Buffer.from(base64, 'base64');
            }
            // raw base64 (sem prefixo data:)
            if (/^[A-Za-z0-9+/]+=*$/.test(image) && !image.startsWith('http')) {
                return Buffer.from(image, 'base64');
            }
            // URL string
            return new URL(image);
        }
        return image;
    }

    /**
     * Normaliza partes de uma mensagem (content array ou parts array do AI SDK UI)
     * para o formato CoreMessage do AI SDK, preservando imagens.
     */
    private normalizeParts(parts: any[]): any[] {
        const result: any[] = [];
        for (const p of parts) {
            if (p.type === 'image' && p.image !== undefined) {
                result.push({ type: 'image', image: this.resolveImageSource(p.image) });
            } else if (p.type === 'text' && p.text) {
                result.push({ type: 'text', text: p.text });
            }
            // step-start, step-finish, reasoning, tool-call etc. são ignorados — não são suportados pelo LLM
        }
        // Garante ao menos uma parte de texto para evitar conteúdo vazio
        if (result.length === 0) result.push({ type: 'text', text: '' });
        return result;
    }

    private normalizeToCoreMessages(messages: any[]): any[] {
        return messages.map(msg => {
            const role = msg.role as 'user' | 'assistant' | 'system' | 'tool';

            let content: any;

            // Formato AI SDK UI: msg.parts = [{ type: 'text', text: '...' }, { type: 'image', image: '...' }]
            if (msg.parts && Array.isArray(msg.parts)) {
                content = this.normalizeParts(msg.parts);
            }
            // Formato OpenAI-style: msg.content = [{ type: 'text', text: '...' }, { type: 'image_url', image_url: { url: '...' } }]
            else if (Array.isArray(msg.content)) {
                content = msg.content.map((p: any) => {
                    if (p.type === 'image_url') {
                        return { type: 'image', image: this.resolveImageSource(p.image_url?.url ?? p.image_url) };
                    }
                    if (p.type === 'image') {
                        return { type: 'image', image: this.resolveImageSource(p.image) };
                    }
                    return p;
                });
            }
            // String simples
            else {
                content = msg.content ?? '';
            }

            const cleanMsg: any = { role, content };
            if (msg.tool_calls) cleanMsg.tool_calls = msg.tool_calls;
            if (msg.tool_results) cleanMsg.tool_results = msg.tool_results;

            return cleanMsg;
        });
    }

    /** Lê todos os modelos de um pool do config.yaml. Retorna [] se pool não existe ou está vazio. */
    private async getModelsForPool(poolName: string): Promise<string[]> {
        try {
            const configPath = process.env.LITELLM_CONFIG_PATH ||
                path.join(process.cwd(), 'litellm/config.yaml');

            const fileContents = await readFile(configPath, 'utf8');
            const config = yaml.load(fileContents) as any;

            if (!config?.model_list || !Array.isArray(config.model_list)) {
                console.warn('[LlmService] config.yaml sem model_list válido.');
                return [];
            }

            return config.model_list
                .filter((m: any) => m.model_info?.pool === poolName)
                .map((m: any) => m.model_name);
        } catch (error: any) {
            console.error('[LlmService] Erro ao ler config:', error.message);
            return [];
        }
    }

    /** Consulta o LiteLLM para obter os IDs de modelos registrados. */
    private async getRegisteredModelIds(): Promise<Set<string>> {
        try {
            const response = await fetch(`${this.litellmBaseURL}/models`, {
                headers: { Authorization: `Bearer ${this.litellmApiKey}` },
            });
            if (!response.ok) return new Set();
            const data = await response.json();
            return new Set(data.data?.map((m: any) => m.id) ?? []);
        } catch {
            return new Set();
        }
    }

    /** Retorna quais modalidades têm modelos configurados no config.yaml. */
    async getAvailablePools(): Promise<Record<string, boolean>> {
        const entries = await Promise.all(
            Object.entries(MODALITY_POOL).map(async ([modality, pool]) => {
                const models = await this.getModelsForPool(pool);
                return [modality, models.length > 0] as [string, boolean];
            }),
        );
        return Object.fromEntries(entries);
    }

    /** Throw padronizado quando o pool não tem modelos configurados. */
    private throwPoolEmpty(pool: string): never {
        throw new HttpException(
            {
                error: 'NO_MODELS_CONFIGURED',
                pool,
                message: `Nenhum modelo configurado para o pool "${pool}" no momento.`,
            },
            HttpStatus.UNPROCESSABLE_ENTITY,
        );
    }

    /** Throw padronizado quando todos os modelos do pool falharam. */
    private throwAllFailed(pool: string, attempted: string[]): never {
        throw new HttpException(
            {
                error: 'ALL_MODELS_FAILED',
                pool,
                attempted,
                message: `Todos os modelos do pool "${pool}" falharam neste momento. Tente novamente em alguns minutos.`,
            },
            HttpStatus.SERVICE_UNAVAILABLE,
        );
    }

    /** Endpoint legado — mantido para compatibilidade. */
    async generateResponse(prompt: string, noCache?: boolean): Promise<string> {
        const pool = MODALITY_POOL.text;
        const modelsInPool = await this.getModelsForPool(pool);
        const targetModel = modelsInPool[0] ?? pool;

        try {
            const response = await generateText({
                model: this.litellmProvider.chatModel(targetModel),
                prompt,
                headers: noCache ? { 'no-cache': 'true' } : {},
            });
            return response.text;
        } catch (error: any) {
            throw new HttpException(
                { error: 'LLM_ERROR', message: error.message },
                HttpStatus.BAD_GATEWAY,
            );
        }
    }

    async streamFreeChat(options: ChatOptions): Promise<{ result: StreamTextResult<any, any>; realModelId: string }> {
        const { messages, system, temperature } = options;
        const pool = MODALITY_POOL.text;
        const coreMessages = this.normalizeToCoreMessages(messages);

        const [modelsInPool, registeredIds] = await Promise.all([
            this.getModelsForPool(pool),
            this.getRegisteredModelIds(),
        ]);

        if (modelsInPool.length === 0) this.throwPoolEmpty(pool);

        const candidates = registeredIds.size > 0
            ? modelsInPool.filter(m => registeredIds.has(m))
            : modelsInPool;

        const targetModel = candidates.length > 0 ? candidates[0] : modelsInPool[0];

        if (candidates.length === 0) {
            console.warn(`[LlmService] Nenhum modelo do pool "${pool}" registrado no LiteLLM. Usando "${targetModel}" mesmo assim.`);
        }

        console.log(`[LlmService] Stream: "${targetModel}" (${candidates.length}/${modelsInPool.length} candidatos registrados)`);

        const result = streamText({
            model: this.litellmProvider.chatModel(targetModel),
            messages: coreMessages,
            ...(system && { system }),
            ...(temperature !== undefined && { temperature }),
        });

        return { result, realModelId: targetModel };
    }

    async generateFreeChat(options: ChatOptions): Promise<GenerateTextResult> {
        const { messages, system, temperature } = options;
        const pool = MODALITY_POOL.text;
        const coreMessages = this.normalizeToCoreMessages(messages);

        const modelsInPool = await this.getModelsForPool(pool);

        if (modelsInPool.length === 0) this.throwPoolEmpty(pool);

        const startTime = Date.now();

        for (const modelName of modelsInPool) {
            try {
                console.log(`[LlmService] Text generate: tentando "${modelName}"...`);

                const result = await generateText({
                    model: this.litellmProvider.chatModel(modelName),
                    messages: coreMessages,
                    ...(system && { system }),
                    ...(temperature !== undefined && { temperature }),
                });

                const responseTime = ((Date.now() - startTime) / 1000).toFixed(1);
                console.log(`[LlmService] Text OK: "${modelName}" em ${responseTime}s`);

                return {
                    modality: 'text',
                    text: result.text,
                    metadata: { model: modelName, pool, usage: result.usage, responseTime: `${responseTime}s` },
                };
            } catch (error: any) {
                console.warn(`[LlmService] "${modelName}" falhou: ${error.message}. Tentando próximo...`);
            }
        }

        this.throwAllFailed(pool, modelsInPool);
    }

    async generateFreeImage(prompt: string, n: number = 1, size: string = '1024x1024'): Promise<GenerateImageResult> {
        const pool = MODALITY_POOL.image;
        const modelsInPool = await this.getModelsForPool(pool);

        if (modelsInPool.length === 0) this.throwPoolEmpty(pool);

        const startTime = Date.now();

        for (const modelName of modelsInPool) {
            try {
                console.log(`[LlmService] Image generate: tentando "${modelName}"...`);

                const response = await fetch(`${this.litellmBaseURL}/images/generations`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        Authorization: `Bearer ${this.litellmApiKey}`,
                    },
                    body: JSON.stringify({ model: modelName, prompt, n, size }),
                });

                if (!response.ok) {
                    const err = await response.text();
                    throw new Error(`HTTP ${response.status}: ${err}`);
                }

                const data = await response.json();
                const responseTime = ((Date.now() - startTime) / 1000).toFixed(1);
                console.log(`[LlmService] Image OK: "${modelName}" em ${responseTime}s`);

                return {
                    modality: 'image',
                    images: data.data.map((img: any) => ({
                        ...(img.b64_json && { base64: img.b64_json }),
                        ...(img.url && { url: img.url }),
                    })),
                    metadata: { model: modelName, pool, responseTime: `${responseTime}s` },
                };
            } catch (error: any) {
                console.warn(`[LlmService] Image "${modelName}" falhou: ${error.message}. Tentando próximo...`);
            }
        }

        this.throwAllFailed(pool, modelsInPool);
    }

    async generateFreeEmbedding(input: string | string[]): Promise<GenerateEmbeddingResult> {
        const pool = MODALITY_POOL.embedding;
        const modelsInPool = await this.getModelsForPool(pool);

        if (modelsInPool.length === 0) this.throwPoolEmpty(pool);

        const startTime = Date.now();

        for (const modelName of modelsInPool) {
            try {
                console.log(`[LlmService] Embedding generate: tentando "${modelName}"...`);

                const response = await fetch(`${this.litellmBaseURL}/embeddings`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        Authorization: `Bearer ${this.litellmApiKey}`,
                    },
                    body: JSON.stringify({ model: modelName, input }),
                });

                if (!response.ok) {
                    const err = await response.text();
                    throw new Error(`HTTP ${response.status}: ${err}`);
                }

                const data = await response.json();
                const responseTime = ((Date.now() - startTime) / 1000).toFixed(1);
                console.log(`[LlmService] Embedding OK: "${modelName}" em ${responseTime}s`);

                return {
                    modality: 'embedding',
                    embeddings: data.data.map((d: any) => d.embedding),
                    metadata: { model: modelName, pool, usage: data.usage, responseTime: `${responseTime}s` },
                };
            } catch (error: any) {
                console.warn(`[LlmService] Embedding "${modelName}" falhou: ${error.message}. Tentando próximo...`);
            }
        }

        this.throwAllFailed(pool, modelsInPool);
    }

    async generateFreeAudio(input: string, voice: string = 'alloy', format: string = 'mp3'): Promise<GenerateAudioResult> {
        const pool = MODALITY_POOL.audio;
        const modelsInPool = await this.getModelsForPool(pool);

        if (modelsInPool.length === 0) this.throwPoolEmpty(pool);

        const startTime = Date.now();

        for (const modelName of modelsInPool) {
            try {
                console.log(`[LlmService] Audio generate: tentando "${modelName}"...`);

                const response = await fetch(`${this.litellmBaseURL}/audio/speech`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        Authorization: `Bearer ${this.litellmApiKey}`,
                    },
                    body: JSON.stringify({
                        model: modelName,
                        input,
                        voice,
                        response_format: format,
                    }),
                });

                if (!response.ok) {
                    const err = await response.text();
                    throw new Error(`HTTP ${response.status}: ${err}`);
                }

                const buffer = await response.arrayBuffer();
                const base64 = Buffer.from(buffer).toString('base64');
                const responseTime = ((Date.now() - startTime) / 1000).toFixed(1);
                console.log(`[LlmService] Audio OK: "${modelName}" em ${responseTime}s`);

                return {
                    modality: 'audio',
                    audio: base64,
                    format,
                    metadata: { model: modelName, pool, responseTime: `${responseTime}s` },
                };
            } catch (error: any) {
                console.warn(`[LlmService] Audio "${modelName}" falhou: ${error.message}. Tentando próximo...`);
            }
        }

        this.throwAllFailed(pool, modelsInPool);
    }

    /** Detecta se o texto do usuário é uma solicitação de geração de imagem. */
    detectImageIntent(text: string): boolean {
        return IMAGE_INTENT_PATTERNS.some(p => p.test(text));
    }

    /** Extrai o texto puro da última mensagem do usuário (suporta string, content array e parts). */
    extractLastUserText(messages: any[]): string {
        const lastUser = [...messages].reverse().find(m => m.role === 'user');
        if (!lastUser) return '';
        if (typeof lastUser.content === 'string') return lastUser.content;
        if (Array.isArray(lastUser.content)) {
            return lastUser.content
                .filter((p: any) => p.type === 'text')
                .map((p: any) => p.text ?? '')
                .join(' ');
        }
        if (Array.isArray(lastUser.parts)) {
            return lastUser.parts
                .filter((p: any) => p.type === 'text')
                .map((p: any) => p.text ?? '')
                .join(' ');
        }
        return '';
    }
}
