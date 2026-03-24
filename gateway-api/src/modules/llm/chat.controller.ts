/**
 * @fileoverview Controller de geração com suporte a múltiplas modalidades
 * @description Expõe rotas de geração para texto, imagem e embedding usando pools de modelos
 *   gratuitos do LiteLLM. O campo `modality` seleciona o pool correto automaticamente.
 *
 *   Modalidades disponíveis:
 *   - "text"      → pool free-models-text      (chat/completions)
 *   - "image"     → pool free-models-image     (images/generations)
 *   - "embedding" → pool free-models-embedding (embeddings)
 *
 *   Códigos de erro:
 *   - 422 NO_MODELS_CONFIGURED — pool sem modelos configurados neste momento
 *   - 503 ALL_MODELS_FAILED    — pool tem modelos mas todos falharam
 *
 * @author Bryan Marvila
 * @version 4.0.0
 * @since 2026-03-22
 */
import { Controller, Post, Get, Body, UseGuards, BadRequestException, Res } from '@nestjs/common';
import type { Response } from 'express';
import { randomUUID } from 'crypto';
import { LlmService, MODALITY_POOL } from './llm.service';
import { AuthGuard } from '../auth/auth/auth.guard';
import { z } from 'zod';

const chatSchema = z.object({
    prompt: z.string().min(2, 'O prompt precisa ter pelo menos 2 caracteres.'),
    noCache: z.boolean().optional(),
});

const messagePart = z.union([
    // parte de texto
    z.object({ type: z.literal('text'), text: z.string() }).passthrough(),
    // parte de imagem (formato interno): image pode ser URL string, base64, data URI
    z.object({ type: z.literal('image'), image: z.any() }).passthrough(),
    // parte de imagem (formato OpenAI-compat): { type: 'image_url', image_url: { url: '...' } }
    z.object({ type: z.literal('image_url'), image_url: z.any() }).passthrough(),
    // catch-all: AI SDK envia partes como step-start, reasoning, step-finish, tool-call, etc.
    z.object({ type: z.string() }).passthrough(),
]);

const messageSchema = z.object({
    role: z.enum(['user', 'assistant', 'system', 'tool']),
    // content pode ser string, array de partes (OpenAI-style) ou ausente
    content: z.union([z.string(), z.array(messagePart)]).optional(),
    // parts: formato AI SDK UI (useChat)
    parts: z.array(messagePart).optional(),
    tool_calls: z.array(z.any()).optional(),
    tool_results: z.array(z.any()).optional(),
}).passthrough();

const freeChatSchema = z.object({
    messages: z.array(messageSchema).min(1, 'Envie pelo menos uma mensagem.'),
    model: z.string().optional(),
    system: z.string().optional(),
    temperature: z.number().min(0).max(2).optional(),
    forceModality: z.enum(['image', 'audio']).optional(),
});

const generateSchema = z.object({
    modality: z.enum(['text', 'image', 'embedding', 'audio']).default('text'),

    // --- text ---
    messages: z.array(messageSchema).optional(),
    system: z.string().optional(),
    temperature: z.number().min(0).max(2).optional(),

    // --- image ---
    prompt: z.string().optional(),
    n: z.number().int().min(1).max(4).optional(),
    size: z.string().optional(),

    // --- embedding ---
    input: z.union([z.string(), z.array(z.string())]).optional(),

    // --- audio (TTS) ---
    // `prompt` também é o texto a ser sintetizado (campo compartilhado com image)
    voice: z.string().optional(),   // ex: "alloy", "nova", "shimmer" — depende do modelo
    format: z.string().optional(),  // ex: "mp3", "wav", "opus" — default: "mp3"
});

@Controller('api/chat')
export class ChatController {
    constructor(private readonly llmService: LlmService) { }

    /**
     * Retorna quais pools de modalidade têm modelos configurados.
     * Usado pelo frontend para habilitar/desabilitar botões de modo.
     */
    @Get('pools')
    async getAvailablePools() {
        return this.llmService.getAvailablePools();
    }

    /**
     * Endpoint legado de geração de texto (compatibilidade)
     */
    @Post()
    @UseGuards(AuthGuard)
    async generate(@Body() body: any) {
        const parsed = chatSchema.safeParse(body);
        if (!parsed.success) {
            throw new BadRequestException(parsed.error.format());
        }

        const { prompt, noCache } = parsed.data;
        const responseText = await this.llmService.generateResponse(prompt, noCache);

        return { message: responseText };
    }

    /**
     * Endpoint de conversa gratuita com streaming SSE.
     * Usa exclusivamente pools de modelos gratuitos do LiteLLM.
     * Suporta `system` prompt para injeção de contexto (RAG).
     * Aplica sliding window de 15 mensagens para otimizar contexto.
     */
    @Post('free')
    async streamFree(@Body() body: any, @Res() res: Response) {
        console.log('[ChatController] POST /free:', JSON.stringify(body).slice(0, 500));
        const parsed = freeChatSchema.safeParse(body);
        if (!parsed.success) {
            console.error('[ChatController] Validação:', JSON.stringify(parsed.error.format()));
            throw new BadRequestException(parsed.error.format());
        }

        const { messages, system, temperature, forceModality } = parsed.data;
        const startTime = Date.now();

        const lastUserText = this.llmService.extractLastUserText(messages);

        // Modo forçado pelo cliente (botão de imagem/áudio) ou detecção automática
        if (forceModality === 'image' || (lastUserText && this.llmService.detectImageIntent(lastUserText))) {
            const prompt = lastUserText || '';
            console.log(`[ChatController] Modo imagem ${forceModality ? '(forçado)' : '(detectado)'}: "${prompt.slice(0, 80)}"`);
            return this.respondWithGeneratedImage(prompt, res, startTime);
        }

        if (forceModality === 'audio') {
            const prompt = lastUserText || '';
            console.log(`[ChatController] Modo áudio forçado: "${prompt.slice(0, 80)}"`);
            return this.respondWithGeneratedAudio(prompt, res, startTime);
        }

        const MAX_CONTEXT_MESSAGES = 15;
        const windowedMessages = messages.length > MAX_CONTEXT_MESSAGES
            ? messages.slice(-MAX_CONTEXT_MESSAGES)
            : messages;

        console.log(`[ChatController] Msgs: ${messages.length} total, ${windowedMessages.length} ao LLM`);

        const { result, realModelId } = await this.llmService.streamFreeChat({
            messages: windowedMessages as any[],
            system,
            temperature,
        });

        console.log(`[ChatController] Iniciando stream com realModelId: ${realModelId}`);

        (result as any).pipeUIMessageStreamToResponse(res, {
            messageMetadata: ({ part }: { part: any }) => {
                if (part.type === 'start') {
                    return { model: realModelId, provider: 'litellm' };
                }
                if (part.type === 'finish') {
                    const responseTime = ((Date.now() - startTime) / 1000).toFixed(1);
                    return { model: realModelId, usage: part.usage, responseTime: `${responseTime}s` };
                }
            },
        });
    }

    /**
     * Escreve uma resposta SSE no formato AI SDK Data Stream v1 com a imagem gerada.
     * Se a geração falhar, escreve uma mensagem de erro no stream.
     */
    private async respondWithGeneratedImage(prompt: string, res: Response, startTime: number): Promise<void> {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('X-Vercel-AI-Data-Stream', 'v1');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders();

        const msgId = randomUUID();
        const w = (part: string) => res.write(part);

        w(`f:${JSON.stringify({ messageId: msgId })}\n`);

        try {
            const imageResult = await this.llmService.generateFreeImage(prompt);
            const responseTime = ((Date.now() - startTime) / 1000).toFixed(1);
            const img = imageResult.images[0];

            const annotation = {
                type: 'generated-image',
                ...(img.base64 && { base64: img.base64 }),
                ...(img.url && { url: img.url }),
                format: imageResult.metadata.model.includes('flux') ? 'webp' : 'png',
                model: imageResult.metadata.model,
                responseTime: `${responseTime}s`,
            };

            console.log(`[ChatController] Imagem gerada com "${annotation.model}" em ${responseTime}s`);

            w(`8:${JSON.stringify([annotation])}\n`);
        } catch (error: any) {
            const body = typeof error.getResponse === 'function' ? error.getResponse() as any : null;
            const isNoModels = body?.error === 'NO_MODELS_CONFIGURED';

            const errorText = isNoModels
                ? 'Não há modelos de geração de imagem disponíveis no momento. Tente novamente mais tarde.'
                : 'Todos os modelos de imagem falharam neste momento. Tente novamente em alguns minutos.';

            console.warn(`[ChatController] Falha na geração de imagem: ${error.message ?? body?.error}`);
            w(`0:${JSON.stringify(errorText)}\n`);
        }

        const usage = JSON.stringify({ promptTokens: 0, completionTokens: 0 });
        w(`e:${JSON.stringify({ finishReason: 'stop', usage: JSON.parse(usage), isContinued: false })}\n`);
        w(`d:${JSON.stringify({ finishReason: 'stop', usage: JSON.parse(usage) })}\n`);
        res.end();
    }

    private async respondWithGeneratedAudio(prompt: string, res: Response, startTime: number): Promise<void> {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('X-Vercel-AI-Data-Stream', 'v1');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders();

        const msgId = randomUUID();
        const w = (part: string) => res.write(part);

        w(`f:${JSON.stringify({ messageId: msgId })}\n`);

        try {
            const audioResult = await this.llmService.generateFreeAudio(prompt);
            const responseTime = ((Date.now() - startTime) / 1000).toFixed(1);

            const annotation = {
                type: 'generated-audio',
                base64: audioResult.audio,
                format: audioResult.format,
                model: audioResult.metadata.model,
                responseTime: `${responseTime}s`,
            };

            console.log(`[ChatController] Áudio gerado com "${annotation.model}" em ${responseTime}s`);
            w(`8:${JSON.stringify([annotation])}\n`);
        } catch (error: any) {
            const body = typeof error.getResponse === 'function' ? error.getResponse() as any : null;
            const isNoModels = body?.error === 'NO_MODELS_CONFIGURED';
            const errorText = isNoModels
                ? 'Não há modelos de geração de áudio disponíveis no momento.'
                : 'Todos os modelos de áudio falharam neste momento. Tente novamente.';
            console.warn(`[ChatController] Falha na geração de áudio: ${error.message ?? body?.error}`);
            w(`0:${JSON.stringify(errorText)}\n`);
        }

        const usage = JSON.stringify({ promptTokens: 0, completionTokens: 0 });
        w(`e:${JSON.stringify({ finishReason: 'stop', usage: JSON.parse(usage), isContinued: false })}\n`);
        w(`d:${JSON.stringify({ finishReason: 'stop', usage: JSON.parse(usage) })}\n`);
        res.end();
    }

    /**
     * Endpoint unificado de geração síncrona multi-modalidade.
     *
     * O campo `modality` define qual pool de modelos gratuitos usar:
     * - "text" (padrão): gera texto a partir de `messages`
     * - "image": gera imagem a partir de `prompt`, retorna base64 ou URL
     * - "embedding": gera vetores a partir de `input` (string ou string[])
     * - "audio": sintetiza fala (TTS) a partir de `prompt`, retorna base64 + format
     *
     * Backward-compatible: chamadas sem `modality` são tratadas como "text".
     *
     * Erros possíveis:
     * - 400: campos obrigatórios ausentes para a modalidade escolhida
     * - 422: pool sem modelos configurados (NO_MODELS_CONFIGURED)
     * - 503: todos os modelos falharam neste momento (ALL_MODELS_FAILED)
     */
    @Post('generate')
    async generateChat(@Body() body: any) {
        console.log('[ChatController] POST /generate:', JSON.stringify(body).slice(0, 300));
        const parsed = generateSchema.safeParse(body);
        if (!parsed.success) {
            console.error('[ChatController] Validação:', JSON.stringify(parsed.error.format()));
            throw new BadRequestException(parsed.error.format());
        }

        const { modality, messages, system, temperature, prompt, n, size, input, voice, format } = parsed.data;

        if (modality === 'audio') {
            if (!prompt) {
                throw new BadRequestException(
                    'Campo "prompt" é obrigatório para modality "audio" (texto a ser sintetizado).',
                );
            }
            console.log(`[ChatController] Audio generate — pool: ${MODALITY_POOL.audio}`);
            return this.llmService.generateFreeAudio(prompt, voice, format);
        }

        if (modality === 'image') {
            if (!prompt) {
                throw new BadRequestException(
                    'Campo "prompt" é obrigatório para modality "image".',
                );
            }
            console.log(`[ChatController] Image generate — pool: ${MODALITY_POOL.image}`);
            return this.llmService.generateFreeImage(prompt, n, size);
        }

        if (modality === 'embedding') {
            if (!input) {
                throw new BadRequestException(
                    'Campo "input" é obrigatório para modality "embedding".',
                );
            }
            console.log(`[ChatController] Embedding generate — pool: ${MODALITY_POOL.embedding}`);
            return this.llmService.generateFreeEmbedding(input);
        }

        // modality === 'text' (default)
        if (!messages || messages.length === 0) {
            throw new BadRequestException(
                'Campo "messages" é obrigatório para modality "text".',
            );
        }
        console.log(`[ChatController] Text generate — pool: ${MODALITY_POOL.text}`);
        return this.llmService.generateFreeChat({
            messages: messages as any[],
            system,
            temperature,
        });
    }
}
