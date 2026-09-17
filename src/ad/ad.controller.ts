import { Controller, Get, Post, Put, Patch, Delete, Body, Param, UseGuards, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { AdService } from './ad.service';
import { AdminAuthGuard } from '../auth/admin-auth.guard';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';

// Simple in-memory rate limit cache for ad impressions
const recentViews = new Set<string>();

@Controller('')
export class AdController {
  constructor(private readonly adService: AdService) {}

  // =========================================================================
  // --- PUBLIC / CLIENT ENDPOINTS ---
  // =========================================================================

  @Get('ads/active')
  async getActive(
    @Req() req: Request,
    @Query('country') country?: string,
    @Query('genre') genre?: string,
  ) {
    const detectedCountry = country || (req.headers['cf-ipcountry'] as string) || undefined;
    const campaigns = await this.adService.getActiveCampaigns(detectedCountry, genre);
    const settings = await this.adService.getGlobalSettings();
    return {
      success: true,
      campaigns,
      settings,
    };
  }

  @Post('ads/:id/view')
  async incrementView(@Param('id') id: string, @Req() req: Request) {
    const ip = (req.headers['x-forwarded-for'] as string) || req.socket?.remoteAddress || 'unknown';
    const cacheKey = `${ip}_${id}`;
    
    if (recentViews.has(cacheKey)) {
      return { success: true, message: 'View ignored (rate limited)' };
    }
    recentViews.add(cacheKey);
    setTimeout(() => recentViews.delete(cacheKey), 10000);

    const updated = await this.adService.incrementImpressions(id);
    return {
      success: true,
      data: updated,
    };
  }

  @Post('ads/:id/click')
  async incrementClick(@Param('id') id: string) {
    const updated = await this.adService.incrementClicks(id);
    return {
      success: true,
      data: updated,
    };
  }

  @Post('ads/beacon')
  async pingBeacon(@Body('url') url: string) {
    if (url) {
      await this.adService.pingBeacon(url);
    }
    return { success: true };
  }

  @Post('ads/:id/claim-reward')
  @UseGuards(JwtAuthGuard)
  async claimReward(@Param('id') id: string, @Req() req: any, @Body() body?: any) {
    const userId = req.user.sub;
    const movieTitle = body?.movieTitle;
    const result = await this.adService.claimRewardedAd(id, userId, movieTitle);
    return {
      success: true,
      ...result,
    };
  }

  // =========================================================================
  // --- ADMINISTRATIVE CAMPAIGN CRUD & OPERATIONS ---
  // =========================================================================

  @Get('admin/ads/campaigns')
  @UseGuards(AdminAuthGuard)
  async adminGetCampaigns(
    @Query('type') type?: string,
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    const result = await this.adService.getCampaigns({
      type,
      status,
      search,
      page: page ? parseInt(page, 10) : undefined,
      limit: limit ? parseInt(limit, 10) : undefined,
    });
    return { success: true, ...result };
  }

  @Get('admin/ads/campaigns/:id')
  @UseGuards(AdminAuthGuard)
  async adminGetCampaign(@Param('id') id: string) {
    const campaign = await this.adService.getCampaignById(id);
    return { success: true, data: campaign };
  }

  @Post('admin/ads/campaigns')
  @UseGuards(AdminAuthGuard)
  async adminCreateCampaign(@Body() body: any) {
    const campaign = await this.adService.createCampaign(body);
    return { success: true, data: campaign };
  }

  @Put('admin/ads/campaigns/:id')
  @UseGuards(AdminAuthGuard)
  async adminUpdateCampaign(@Param('id') id: string, @Body() body: any) {
    const campaign = await this.adService.updateCampaign(id, body);
    return { success: true, data: campaign };
  }

  @Patch('admin/ads/campaigns/:id/toggle')
  @UseGuards(AdminAuthGuard)
  async adminToggleCampaign(@Param('id') id: string) {
    const campaign = await this.adService.toggleCampaign(id);
    return { success: true, data: campaign };
  }

  @Delete('admin/ads/campaigns/:id')
  @UseGuards(AdminAuthGuard)
  async adminDeleteCampaign(@Param('id') id: string) {
    await this.adService.deleteCampaign(id);
    return { success: true, message: 'Campaign deleted successfully' };
  }

  @Post('admin/ads/campaigns/:id/reset-stats')
  @UseGuards(AdminAuthGuard)
  async adminResetStats(@Param('id') id: string) {
    const campaign = await this.adService.resetCampaignStats(id);
    return { success: true, data: campaign };
  }

  @Get('admin/ads/stats')
  @UseGuards(AdminAuthGuard)
  async adminGetStats() {
    const stats = await this.adService.getCampaignStats();
    return { success: true, data: stats };
  }

  @Get('admin/ads/payouts')
  @UseGuards(AdminAuthGuard)
  async adminGetPayoutLogs(@Query('limit') limit?: string) {
    const logs = await this.adService.getRewardPayoutLogs(limit ? parseInt(limit, 10) : 25);
    return { success: true, data: logs };
  }

  // =========================================================================
  // --- ADMINISTRATIVE GLOBAL SETTINGS ---
  // =========================================================================

  @Get('admin/ads/settings')
  @UseGuards(AdminAuthGuard)
  async adminGetSettings() {
    const settings = await this.adService.getGlobalSettings();
    return {
      success: true,
      data: settings,
    };
  }

  @Post('admin/ads/settings')
  @UseGuards(AdminAuthGuard)
  async adminUpdateSettings(@Body() body: any) {
    const settings = await this.adService.updateGlobalSettings({
      adsEnabled: body.adsEnabled !== undefined ? Boolean(body.adsEnabled) : true,
      midrollInterval: parseInt(body.midrollInterval) || 300,
      maxAdsPerVideo: parseInt(body.maxAdsPerVideo) || 3,
      maxPrerollAds: parseInt(body.maxPrerollAds) || 1,
      maxMidrollAds: parseInt(body.maxMidrollAds) || 1,
      maxPostrollAds: parseInt(body.maxPostrollAds) || 1,
      adCooldownSeconds: body.adCooldownSeconds !== undefined ? parseInt(body.adCooldownSeconds) : 0,
      maxDailyAdRewards: body.maxDailyAdRewards !== undefined ? parseInt(body.maxDailyAdRewards) : 5,
      defaultRewardCoins: body.defaultRewardCoins !== undefined ? parseInt(body.defaultRewardCoins) : 25,
      campaignPriority: body.campaignPriority || 'CUSTOM_FIRST',
      adProvider: body.adProvider || 'EXOCLICK',
      videoAdProvider: body.videoAdProvider || 'EXOCLICK',
      exoclickVastUrl: body.exoclickVastUrl !== undefined ? String(body.exoclickVastUrl).trim() : '',
      adsterraVastUrl: body.adsterraVastUrl !== undefined ? String(body.adsterraVastUrl).trim() : '',
      adsterraDirectLink: body.adsterraDirectLink !== undefined ? String(body.adsterraDirectLink).trim() : '',
      adsterraBannerEnabled: body.adsterraBannerEnabled !== undefined ? Boolean(body.adsterraBannerEnabled) : true,
      adsterraVideoEnabled: body.adsterraVideoEnabled !== undefined ? Boolean(body.adsterraVideoEnabled) : true,
      monetagSmartlinkUrl: body.monetagSmartlinkUrl || 'https://omg10.com/4/11766191',
      monetagBannerEnabled: body.monetagBannerEnabled !== undefined ? Boolean(body.monetagBannerEnabled) : true,
      monetagVideoEnabled: body.monetagVideoEnabled !== undefined ? Boolean(body.monetagVideoEnabled) : true,
      monetagPopupEnabled: body.monetagPopupEnabled !== undefined ? Boolean(body.monetagPopupEnabled) : true,
      monetagRewardEnabled: body.monetagRewardEnabled !== undefined ? Boolean(body.monetagRewardEnabled) : true,
    });
    return {
      success: true,
      data: settings,
    };
  }

  @Post('admin/ads/vast-test')
  @UseGuards(AdminAuthGuard)
  async adminTestVast(@Body('vastUrl') vastUrl: string) {
    const result = await this.adService.testVastTag(vastUrl);
    return result;
  }
}
