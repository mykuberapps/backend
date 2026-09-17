import { Controller, Get, Post, Body, Query, Req, UseGuards, HttpCode, HttpStatus } from '@nestjs/common';
import { AuditService } from './audit.service';
import { AdminAuthGuard } from '../auth/admin-auth.guard';

@Controller('admin/logs')
export class AuditController {
  constructor(private readonly auditService: AuditService) {}

  @Post('report')
  @HttpCode(HttpStatus.OK)
  async report(
    @Req() req: any,
    @Body() body: {
      project: string;
      userId?: string;
      userEmail?: string;
      userRole?: string;
      action: string;
      details?: string;
    },
  ) {
    const ipAddress = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || null;
    const userAgent = req.headers['user-agent'] || null;

    const result = await this.auditService.createLog(
      body.project,
      body.userId || null,
      body.userEmail || null,
      body.userRole || 'guest',
      body.action,
      body.details || null,
      ipAddress,
      userAgent,
    );

    return { success: true, id: result?.id };
  }

  @Get('')
  @UseGuards(AdminAuthGuard)
  async getLogs(
    @Query('project') project?: string,
    @Query('userRole') userRole?: string,
    @Query('action') action?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    const data = await this.auditService.getLogs({
      project,
      userRole,
      action,
      search,
      page: page ? parseInt(page) : undefined,
      limit: limit ? parseInt(limit) : undefined,
    });
    return { success: true, ...data };
  }
}
