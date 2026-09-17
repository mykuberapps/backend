import { Controller, Get, Post, Delete, Body, Param, Query, UseGuards, HttpCode, HttpStatus } from '@nestjs/common';
import { SentryService } from './sentry.service';
import { AdminAuthGuard } from '../auth/admin-auth.guard';

@Controller('admin/sentry')
export class SentryController {
  constructor(private readonly sentryService: SentryService) {}

  // Public endpoint for reporting exceptions from client apps
  @Post('report')
  @HttpCode(HttpStatus.OK)
  async report(
    @Body() body: {
      project: string;
      title: string;
      culprit: string;
      stack?: string;
      level?: string;
    },
  ) {
    const result = await this.sentryService.reportError(
      body.project,
      body.title,
      body.culprit,
      body.stack,
      body.level,
    );
    return { success: true, id: result.id };
  }

  // Guarded administrative endpoints
  @Get('errors')
  @UseGuards(AdminAuthGuard)
  async getErrors(@Query('status') status?: string) {
    const data = await this.sentryService.getErrors(status);
    return { success: true, data };
  }

  @Post('errors/:id/status')
  @UseGuards(AdminAuthGuard)
  async updateStatus(
    @Param('id') id: string,
    @Body('status') status: string,
  ) {
    await this.sentryService.updateStatus(id, status);
    return { success: true };
  }

  @Post('errors/bulk-status')
  @UseGuards(AdminAuthGuard)
  async bulkUpdateStatus(
    @Body() body: { ids: string[]; status: string },
  ) {
    const result = await this.sentryService.bulkUpdateStatus(body.ids, body.status);
    return { success: true, ...result };
  }

  @Delete('errors/resolved')
  @UseGuards(AdminAuthGuard)
  async clearResolved() {
    const result = await this.sentryService.clearResolved();
    return { success: true, ...result };
  }
}
