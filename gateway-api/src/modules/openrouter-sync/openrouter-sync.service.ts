/**
 * @fileoverview Serviço de sincronização de modelos gratuitos do OpenRouter
 * @description Busca modelos gratuitos do OpenRouter via API interna do frontend
 *              e atualiza o config.yaml do LiteLLM com os pools de balanceamento.
 * @author Bryan Marvila
 * @version 1.0.0
 * @since 2026-03-14
 */
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { readFile, writeFile, stat } from 'fs/promises';
import * as path from 'path';
import * as yaml from 'js-yaml';
import * as http from 'http';

const FRONTEND_API_URL = 'https://openrouter.ai/api/frontend/models/find';

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

type Modality = 'text' | 'image' | 'embeddings';

interface FreeModelEntry {
    id: string;
    poolName: string;
}

const MODALITY_TO_POOL: Record<Modality, string> = {
    text: 'free-models-text',
    image: 'free-models-image',
    embeddings: 'free-models-embedding',
};

interface TextOrderPool {
    order: string;
    poolName: string;
}

const TEXT_ORDER_POOLS: TextOrderPool[] = [
    { order: 'most-popular',           poolName: 'free-models-text' },
    { order: 'context-high-to-low',    poolName: 'free-models-context' },
    { order: 'top-weekly',             poolName: 'free-models-top-weekly' },
    { order: 'throughput-high-to-low', poolName: 'free-models-throughput' },
    { order: 'latency-low-to-high',    poolName: 'free-models-fast' },
    { order: 'newest',                 poolName: 'free-models-newest' },
];

@Injectable()
export class OpenRouterSyncService implements OnModuleInit {
    private readonly logger = new Logger(OpenRouterSyncService.name);
    readonly configPath: string;

    constructor() {
        this.configPath =
            process.env.LITELLM_CONFIG_PATH ||
            path.resolve(process.cwd(), '../litellm/config.yaml');
    }

    async onModuleInit(): Promise<void> {
        await this.syncIfStale();
    }

    @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT)
    async handleDailySync(): Promise<void> {
        this.logger.log('Sincronização diária iniciada.');
        await this.syncFreeModels();
    }

    async syncIfStale(): Promise<void> {
        try {
            const stats = await stat(this.configPath).catch(() => null);

            if (!stats) {
                this.logger.warn(`config.yaml não encontrado em ${this.configPath}. Sincronizando pela primeira vez...`);
                await this.syncFreeModels();
                return;
            }

            const ageMs = Date.now() - stats.mtimeMs;

            if (ageMs > TWENTY_FOUR_HOURS_MS) {
                this.logger.log(`config.yaml desatualizado (${(ageMs / 3_600_000).toFixed(1)}h). Sincronizando...`);
                await this.syncFreeModels();
            } else {
                this.logger.log(`config.yaml recente (${(ageMs / 3_600_000).toFixed(1)}h). Nenhuma ação.`);
            }
        } catch (error) {
            this.logger.error(`Erro crítico no syncIfStale: ${error.message}`, error.stack);
        }
    }

    async syncFreeModels(): Promise<void> {
        try {
            const specializedEntries = await this.fetchSpecializedModalities();
            const specializedSlugs = new Set(specializedEntries.map(e => e.id));

            const textEntries: FreeModelEntry[] = [];
            for (const { order, poolName } of TEXT_ORDER_POOLS) {
                const slugs = await this.fetchFreeModelsByModality('text', order);
                const entries = slugs
                    .filter(slug => !specializedSlugs.has(slug))
                    .map(slug => ({
                        id: slug.endsWith(':free') ? slug : `${slug}:free`,
                        poolName,
                    }));
                textEntries.push(...entries);
                this.logger.log(`text/${order}: ${entries.length} modelos → pool "${poolName}"`);
            }

            const allEntries = [...specializedEntries, ...textEntries];

            if (allEntries.length === 0) {
                this.logger.warn('Nenhum modelo gratuito encontrado.');
                return;
            }

            this.logger.log(`${allEntries.length} entradas totais. Atualizando YAML...`);
            await this.persistToYaml(allEntries);
        } catch (error) {
            this.logger.error('Falha na sincronização.', error);
        }
    }

    async fetchFreeModelsByModality(modality: Modality, order = 'most-popular'): Promise<string[]> {
        const params = new URLSearchParams({ fmt: 'cards', max_price: '0', order });

        if (modality !== 'text') {
            params.set('output_modalities', modality);
        }

        const url = `${FRONTEND_API_URL}?${params.toString()}`;
        const response = await fetch(url, {
            headers: { 'User-Agent': 'Mozilla/5.0 (compatible; OmniBridge/1.0)' },
        });

        if (!response.ok) {
            this.logger.warn(`Falha ao buscar ${modality}: ${response.statusText}`);
            return [];
        }

        const data = await response.json();
        const models = data?.data?.models ?? data?.data ?? [];

        if (!Array.isArray(models)) {
            this.logger.warn(`Resposta inesperada para ${modality}.`);
            return [];
        }

        return models
            .map((m: any) => m.slug ?? m.id)
            .filter(Boolean)
            .map((slug: string) => slug.startsWith('openrouter/') ? slug.slice('openrouter/'.length) : slug);
    }

    async persistToYaml(entries: FreeModelEntry[]): Promise<void> {
        let fileContents = '';
        try {
            fileContents = await readFile(this.configPath, 'utf8');
        } catch {
            this.logger.log('Iniciando novo config.yaml...');
            fileContents = 'model_list: []';
        }

        const config = yaml.load(fileContents) as Record<string, any> || { model_list: [] };

        if (!config || typeof config !== 'object') {
            throw new Error('YAML inválido.');
        }

        const preserved = (config.model_list ?? []).filter(
            (m: any) => !m.model_info?.pool,
        );

        const generated = entries.map(({ id, poolName }) => ({
            model_name: id,
            litellm_params: {
                model: `openrouter/${id}`,
                api_key: 'os.environ/OPENROUTER_API_KEY',
            },
            model_info: {
                id,
                pool: poolName,
            },
        }));

        config.model_list = [...preserved, ...generated];

        // Gera fallbacks para cada modelo de cada pool de texto:
        // cada modelo tem como fallbacks todos os outros do mesmo pool, em ordem circular.
        const fallbacks: Record<string, string[]>[] = [];
        for (const { poolName } of TEXT_ORDER_POOLS) {
            const poolModels = generated
                .filter(m => m.model_info.pool === poolName)
                .map(m => m.model_name);
            if (poolModels.length > 1) {
                for (let i = 0; i < poolModels.length; i++) {
                    const others = [...poolModels.slice(i + 1), ...poolModels.slice(0, i)];
                    fallbacks.push({ [poolModels[i]]: others });
                }
            }
        }

        if (fallbacks.length > 0) {
            config.router_settings = {
                num_retries: 0,
                fallbacks,
            };
        }

        const newYaml = yaml.dump(config, { indent: 2, lineWidth: -1, noRefs: true });
        
        // Em ambientes Docker local no Windows (Bind Mounts OCI), usar fs.rename (Atomic Write com inodes)
        // destrói o arquivo original na máquina host e recria, o que faz o docker container perder
        // referência de inode. Então sobrescrevemos diretamente o arquivo:
        await writeFile(this.configPath, newYaml, 'utf8');

        this.logger.log(`✅ config.yaml atualizado com ${entries.length} modelos.`);
        await this.restartLitellm();
    }

    private restartLitellm(): Promise<void> {
        const containerName = process.env.LITELLM_CONTAINER_NAME ?? 'app-omnibridge-litellm';
        return new Promise((resolve) => {
            const req = http.request(
                {
                    socketPath: '/var/run/docker.sock',
                    path: `/containers/${containerName}/restart`,
                    method: 'POST',
                },
                (res) => {
                    if (res.statusCode === 204) {
                        this.logger.log('🔄 LiteLLM reiniciado para carregar o novo config.');
                    } else {
                        this.logger.warn(`Restart do LiteLLM retornou HTTP ${res.statusCode}.`);
                    }
                    resolve();
                },
            );
            req.on('error', (err) => {
                this.logger.warn(`Não foi possível reiniciar o LiteLLM via Docker: ${err.message}`);
                resolve();
            });
            req.end();
        });
    }

    private async fetchSpecializedModalities(): Promise<FreeModelEntry[]> {
        const modalities: Modality[] = ['image', 'embeddings'];
        const entries: FreeModelEntry[] = [];

        for (const modality of modalities) {
            const slugs = await this.fetchFreeModelsByModality(modality);
            const poolName = MODALITY_TO_POOL[modality];
            entries.push(...slugs.map(slug => ({ id: slug, poolName })));
            this.logger.log(`${modality}: ${slugs.length} modelos`);
        }

        return entries;
    }
}
