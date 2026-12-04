import { Injectable } from '@nestjs/common';
import { RedisCacheService } from '@/common/cache/redis-cache.service';

const TTL_SECONDS = 300;

@Injectable()
export class FaqCacheService {
  constructor(private readonly cache: RedisCacheService) {}

  remember<T>(productId: number | null, load: () => Promise<T>) {
    return this.cache.remember(this.key(productId), TTL_SECONDS, load);
  }

  invalidate(productId: number | null) {
    return this.cache.invalidate(this.key(productId), TTL_SECONDS);
  }

  private key(productId: number | null) {
    return `ecom:faqs:v1:${productId === null ? 'website' : `product:${productId}`}`;
  }
}
