import { Injectable } from '@nestjs/common';
import * as throttler from '@nestjs/throttler';
import { PrismaService } from '../prisma.service';
import { Reflector } from '@nestjs/core';

@Injectable()
export class DynamicThrottlerGuard extends throttler.ThrottlerGuard {
  private cachedLimit: number | null = null;
  private cacheExpiresAt = 0;
  private readonly cacheTtlMs = 30_000;

  constructor(
    @throttler.InjectThrottlerOptions() options: throttler.ThrottlerModuleOptions,
    @throttler.InjectThrottlerStorage() storageService: throttler.ThrottlerStorage,
    reflector: Reflector,
    private readonly prisma: PrismaService,
  ) {
    super(options, storageService, reflector);
  }

  protected async handleRequest(requestProps: any): Promise<boolean> {
    const now = Date.now();
    if (this.cachedLimit !== null && now < this.cacheExpiresAt) {
      requestProps.limit = this.cachedLimit;
      return super.handleRequest(requestProps);
    }

    try {
      const settings = await this.prisma.systemSettings.findFirst();
      if (settings) {
        this.cachedLimit = settings.rateLimitLimit;
        this.cacheExpiresAt = now + this.cacheTtlMs;
        requestProps.limit = settings.rateLimitLimit;
      }
    } catch (err) {
      // Fallback to default limit
    }
    return super.handleRequest(requestProps);
  }
}
