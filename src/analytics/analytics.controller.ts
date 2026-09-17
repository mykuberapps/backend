import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AnalyticsService } from './analytics.service';
import { TrackMoveDto, BatchTrackMoveDto } from './dto/track-move.dto';
import { AdminAuthGuard } from '../auth/admin-auth.guard';
import * as express from 'express';

@Controller()
export class AnalyticsController {
  constructor(private readonly analyticsService: AnalyticsService) {}

  // ===========================================================================
  // CLIENT MOVE TELEMETRY INGESTION
  // ===========================================================================

  @Post('analytics/track')
  async trackMove(@Body() dto: TrackMoveDto, @Req() req: express.Request) {
    const ip = req.ip || req.headers['x-forwarded-for']?.toString() || 'unknown';
    const userAgent = req.headers['user-agent'] || 'mobile-app';
    return this.analyticsService.trackMove(dto, ip, userAgent);
  }

  @Post('analytics/track-batch')
  async trackBatch(@Body() dto: BatchTrackMoveDto, @Req() req: express.Request) {
    const ip = req.ip || req.headers['x-forwarded-for']?.toString() || 'unknown';
    const userAgent = req.headers['user-agent'] || 'mobile-app';
    return this.analyticsService.trackBatch(dto.moves, ip, userAgent);
  }

  // ===========================================================================
  // ADMIN GRAPHICAL ANALYTICS (ALL USERS & INDIVIDUAL USERS)
  // ===========================================================================

  @Get('admin/analytics/overview')
  @UseGuards(AdminAuthGuard)
  async getGlobalAnalytics(@Query('range') range: 'today' | '7d' | '30d' | 'all' = '7d') {
    return this.analyticsService.getGlobalAnalytics(range);
  }

  @Get('admin/analytics/users/:id')
  @UseGuards(AdminAuthGuard)
  async getUserAnalytics(
    @Param('id') id: string,
    @Query('page') page = '1',
    @Query('limit') limit = '50',
    @Query('category') category?: string,
  ) {
    return this.analyticsService.getUserAnalytics(id, Number(page), Number(limit), category);
  }

  @Get('admin/analytics/search')
  @UseGuards(AdminAuthGuard)
  async getSearchAnalytics(
    @Query('range') range: 'today' | '7d' | '30d' | 'all' = '7d',
    @Query('type') type: 'ALL' | 'HITS' | 'ZERO_RESULTS' = 'ALL',
    @Query('search') search?: string,
    @Query('page') page = '1',
    @Query('limit') limit = '50',
  ) {
    return this.analyticsService.getSearchAnalytics(
      range,
      type,
      search,
      Number(page),
      Number(limit),
    );
  }

}
