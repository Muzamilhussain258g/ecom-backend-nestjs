import { randomUUID } from 'node:crypto';
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient } from 'redis';

type CatalogCacheGroup = 'categories' | 'products';
const INVALIDATED = 'invalidated:';

@Injectable()
export class RedisCacheService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisCacheService.name);
  private readonly client: ReturnType<typeof createClient>;

  constructor(config: ConfigService) {
    this.client = createClient({
      url: config.get('REDIS_URL', 'redis://127.0.0.1:6379'),
      disableOfflineQueue: true,
      socket: { connectTimeout: 1000, reconnectStrategy: 5000 },
    });
    this.client.on('error', (error: Error) => this.logger.warn(error.message));
  }

  onModuleInit() {
    void this.client
      .connect()
      .catch((error: Error) => this.logger.warn(error.message));
  }

  onModuleDestroy() {
    if (this.client.isOpen) this.client.destroy();
  }

  async remember<T>(
    key: string,
    ttlSeconds: number,
    load: () => Promise<T>,
  ): Promise<T> {
    if (!this.client.isReady) return load();

    let cached: string | null | undefined;
    try {
      cached = await this.connection().get(key);
      if (cached !== null && !cached.startsWith(INVALIDATED)) {
        return JSON.parse(cached) as T;
      }
    } catch (error) {
      this.logger.debug(error);
    }

    const value = await load();
    if (cached === undefined) return value;

    // An admin write or another cache fill may have changed the key during the DB read.
    try {
      await this.connection().eval(
        `if (redis.call('GET', KEYS[1]) or '') == ARGV[1] then
           return redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
         end`,
        {
          keys: [key],
          arguments: [cached ?? '', JSON.stringify(value), String(ttlSeconds)],
        },
      );
    } catch (error) {
      this.logger.debug(error);
    }
    return value;
  }

  async invalidate(key: string, ttlSeconds: number) {
    try {
      await this.connection().set(key, `${INVALIDATED}${randomUUID()}`, {
        expiration: { type: 'EX', value: ttlSeconds },
      });
    } catch (error) {
      this.logger.warn(error);
    }
  }

  private connection() {
    return this.client.withAbortSignal(AbortSignal.timeout(250));
  }

  async rememberCatalog<T>(
    group: CatalogCacheGroup,
    key: string,
    ttlSeconds: number,
    load: () => Promise<T>,
  ): Promise<T> {
    if (!this.client.isReady) return load();

    let generation: string | null;
    try {
      generation = await this.connection().get(this.generationKey(group));
    } catch (error) {
      this.logger.debug(error);
      return load();
    }

    // In-flight loads can only populate the generation they started with.
    return this.remember(
      `ecom:catalog:v1:${group}:${generation ?? 'initial'}:${key}`,
      ttlSeconds,
      load,
    );
  }

  async invalidateCatalog(...groups: CatalogCacheGroup[]) {
    const generation = randomUUID();
    try {
      await this.connection().mSet(
        Object.fromEntries(
          groups.map((group) => [this.generationKey(group), generation]),
        ),
      );
    } catch (error) {
      this.logger.warn(error);
    }
  }

  private generationKey(group: CatalogCacheGroup) {
    return `ecom:catalog:v1:${group}:generation`;
  }
}
