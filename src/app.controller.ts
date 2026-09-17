import { Controller, Get } from '@nestjs/common';
import { AppService } from './app.service';
import { PrismaService } from './prisma.service';

@Controller()
export class AppController {
  constructor(
    private readonly appService: AppService,
    private readonly prisma: PrismaService,
  ) {}

  @Get()
  getHello(): string {
    return this.appService.getHello();
  }

  @Get('test-sentry')
  testSentry(): never {
    throw new Error('Sentry NestJS Test Exception');
  }

  @Get('system/version')
  async getSystemVersion() {
    let settings = await this.prisma.systemSettings.findFirst();
    if (!settings) {
      settings = await this.prisma.systemSettings.create({
        data: {
          rateLimitLimit: 100,
          gatewayAdminKey: process.env.ADMIN_API_KEY || 'kuber_admin_secret_key_2026',
          tokenRotationEnabled: true,
          referralCodeLength: 6,
          referralCodePrefix: 'KUBER',
          appVersion: '1.0.0',
          appDownloadUrl: '',
          appForceUpdate: false,
          maintenanceMode: false,
          maintenanceMessage: 'We are upgrading our servers. Please check back soon!',
          walletEnabled: true,
          adsEnabled: true,
        },
      });
    }

    return {
      success: true,
      currentVersion: settings.appVersion,
      downloadUrl: settings.appDownloadUrl || '',
      isForceUpdate: settings.appForceUpdate,
      maintenanceMode: settings.maintenanceMode,
      maintenanceMessage: settings.maintenanceMessage,
      walletEnabled: settings.walletEnabled,
      adsEnabled: settings.adsEnabled,
    };
  }
}
