import { Controller, Get, Post, Body, Param, Delete, Put, Query, Logger, UseGuards } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { ReferralEventType, ReferralStatus } from '@prisma/client';
import { AdminAuthGuard } from '../auth/admin-auth.guard';

@Controller('admin/referrals')
@UseGuards(AdminAuthGuard)
export class ReferralController {
  private readonly logger = new Logger(ReferralController.name);

  constructor(private readonly prisma: PrismaService) {}

  // --- SETTINGS MANAGEMENT ---

  @Get('settings')
  async getSettings() {
    const settings = await this.prisma.referralSettings.findFirst();
    return { success: true, data: settings };
  }

  @Post('settings')
  async updateSettings(@Body() body: { triggerEvent: ReferralEventType; referrerReward: number; refereeReward: number; maxPerUser?: number; isActive?: boolean }) {
    const existing = await this.prisma.referralSettings.findFirst();
    
    let settings;
    if (existing) {
      settings = await this.prisma.referralSettings.update({
        where: { id: existing.id },
        data: {
          triggerEvent: body.triggerEvent,
          referrerReward: Number(body.referrerReward) || 0,
          refereeReward: Number(body.refereeReward) || 0,
          maxPerUser: body.maxPerUser ? Number(body.maxPerUser) : null,
          isActive: body.isActive ?? true
        }
      });
    } else {
      settings = await this.prisma.referralSettings.create({
        data: {
          triggerEvent: body.triggerEvent,
          referrerReward: Number(body.referrerReward) || 0,
          refereeReward: Number(body.refereeReward) || 0,
          maxPerUser: body.maxPerUser ? Number(body.maxPerUser) : null,
          isActive: body.isActive ?? true
        }
      });
    }
    
    return { success: true, data: settings };
  }

  // --- REFERRAL MONITORING ---

  @Get('matrix')
  async getReferralMatrix() {
    const referrals = await this.prisma.referral.findMany({
      include: {
        referrer: { select: { name: true, phone: true, email: true } },
        referee: { select: { name: true, phone: true, email: true } }
      },
      orderBy: { createdAt: 'desc' }
    });
    return { success: true, data: referrals };
  }

  @Get('logs')
  async getRewardLogs() {
    const logs = await this.prisma.referralRewardLog.findMany({
      orderBy: { createdAt: 'desc' }
    });
    return { success: true, data: logs };
  }

  // --- CODE MANAGEMENT ---

  @Get('codes')
  async getCodes() {
    const codes = await this.prisma.referralCode.findMany({
      include: { user: { select: { name: true, phone: true, email: true } } },
      orderBy: { createdAt: 'desc' }
    });
    return { success: true, data: codes };
  }

  // --- GUIDE CMS ---

  @Get('guide')
  async getGuide() {
    const steps = await this.prisma.referralGuide.findMany({
      orderBy: { stepNumber: 'asc' }
    });
    return { success: true, data: steps };
  }

  @Post('guide')
  async updateGuide(@Body() body: { steps: any[] }) {
    await this.prisma.referralGuide.deleteMany();
    const created = await this.prisma.referralGuide.createMany({
      data: body.steps.map(s => ({
        stepNumber: s.stepNumber,
        title: s.title,
        description: s.description,
        icon: s.icon || 'Info'
      }))
    });
    return { success: true, count: created.count };
  }
}
