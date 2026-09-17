import { Injectable } from '@nestjs/common';
import * as throttler from '@nestjs/throttler';
import { PrismaService } from '../prisma.service';
import { Reflector } from '@nestjs/core';

@Injectable()
export class DynamicThrottlerGuard extends throttler.ThrottlerGuard {
  constructor(
    @throttler.InjectThrottlerOptions() options: throttler.ThrottlerModuleOptions,
    @throttler.InjectThrottlerStorage() storageService: throttler.ThrottlerStorage,
    reflector: Reflector,
    private readonly prisma: PrismaService,
  ) {
    super(options, storageService, reflector);
  }

  protected async handleRequest(requestProps: any): Promise<boolean> {
    try {
      const settings = await this.prisma.systemSettings.findFirst();
      if (settings) {
        requestProps.limit = settings.rateLimitLimit;
      }
    } catch (err) {
      // Fallback to default limit
    }
    return super.handleRequest(requestProps);
  }
}
