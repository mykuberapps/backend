import { Controller, Get, Post, Put, Delete, Param, Body, InternalServerErrorException, NotFoundException, UseGuards, Query } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { AdminAuthGuard } from '../auth/admin-auth.guard';

@Controller('admin')
@UseGuards(AdminAuthGuard)
export class AdminController {
  constructor(private readonly prisma: PrismaService) { }

  // ---------------------------------------------------------------------------
  // PLATFORM STATS (real data for dashboard)
  // ---------------------------------------------------------------------------

  @Get('stats')
  async getStats() {
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

    const [
      totalUsers,
      newUsersThisWeek,
      platformBalance,
      activeWatchSessions,
      totalReferrals,
      rewardedReferrals,
      pendingReferrals,
      suspiciousReferrals,
    ] = await Promise.all([
      this.prisma.user.count(),
      this.prisma.user.count({ where: { createdAt: { gte: sevenDaysAgo } } }),
      this.prisma.wallet.aggregate({ _sum: { balance: true } }),
      this.prisma.watchSession.count({ where: { isCompleted: false, lastSeenAt: { gte: new Date(Date.now() - 2 * 60 * 1000) } } }),
      this.prisma.referral.count(),
      this.prisma.referral.count({ where: { status: 'REWARDED' } }),
      this.prisma.referral.count({ where: { status: 'PENDING' } }),
      this.prisma.referral.count({ where: { isSuspicious: true } }),
    ]);

    return {
      success: true,
      data: {
        users: {
          total: totalUsers,
          newThisWeek: newUsersThisWeek,
        },
        platform: {
          totalCoinBalance: platformBalance._sum?.balance ?? 0,
        },
        streaming: {
          activeWatchSessions,
        },
        referrals: {
          total: totalReferrals,
          rewarded: rewardedReferrals,
          pending: pendingReferrals,
          suspicious: suspiciousReferrals,
        },
      },
    };
  }

    // ---------------------------------------------------------------------------
  // SECURITY LOGS
  // ---------------------------------------------------------------------------
  @Get('security/logs')
  async getSecurityLogs() {
    const logs = await this.prisma.authLog.findMany({
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: {
        user: {
          select: {
            name: true,
            phone: true,
            email: true,
          },
        },
      },
    });

    return {
      success: true,
      data: logs,
    };
  }

  // ---------------------------------------------------------------------------
  // SYSTEM / SECURITY SETTINGS
  // ---------------------------------------------------------------------------
  @Get('system-settings')
  async getSystemSettings() {
    let settings = await this.prisma.systemSettings.findFirst();
    if (!settings) {
      settings = await this.prisma.systemSettings.create({
        data: {
          rateLimitLimit: 100,
          gatewayAdminKey: process.env.ADMIN_API_KEY || 'kuber_admin_secret_key_2026',
          tokenRotationEnabled: true,
          referralCodeLength: 6,
          referralCodePrefix: 'KUBER',
          walletEnabled: true,
          adsEnabled: true,
        },
      });
    }
    return { success: true, data: settings };
  }

  @Post('system-settings')
  async updateSystemSettings(
    @Body()
    body: {
      rateLimitLimit?: number;
      gatewayAdminKey?: string;
      tokenRotationEnabled?: boolean;
      referralCodeLength?: number;
      referralCodePrefix?: string;
      appVersion?: string;
      appDownloadUrl?: string;
      appForceUpdate?: boolean;
      maintenanceMode?: boolean;
      maintenanceMessage?: string;
      walletEnabled?: boolean;
      adsEnabled?: boolean;
    },
  ) {
    let settings = await this.prisma.systemSettings.findFirst();
    if (!settings) {
      settings = await this.prisma.systemSettings.create({
        data: {
          rateLimitLimit: Number(body.rateLimitLimit) ?? 100,
          gatewayAdminKey: body.gatewayAdminKey ?? process.env.ADMIN_API_KEY ?? 'kuber_admin_secret_key_2026',
          tokenRotationEnabled: body.tokenRotationEnabled ?? true,
          referralCodeLength: Number(body.referralCodeLength) ?? 6,
          referralCodePrefix: body.referralCodePrefix ?? 'KUBER',
          appVersion: body.appVersion ?? '1.0.0',
          appDownloadUrl: body.appDownloadUrl ?? '',
          appForceUpdate: body.appForceUpdate ?? false,
          maintenanceMode: body.maintenanceMode ?? false,
          maintenanceMessage: body.maintenanceMessage ?? 'We are upgrading our servers. Please check back soon!',
          walletEnabled: body.walletEnabled ?? true,
          adsEnabled: body.adsEnabled ?? true,
        },
      });
    } else {
      settings = await this.prisma.systemSettings.update({
        where: { id: settings.id },
        data: {
          rateLimitLimit: body.rateLimitLimit !== undefined ? Number(body.rateLimitLimit) : settings.rateLimitLimit,
          gatewayAdminKey: body.gatewayAdminKey !== undefined ? body.gatewayAdminKey : settings.gatewayAdminKey,
          tokenRotationEnabled: body.tokenRotationEnabled !== undefined ? Boolean(body.tokenRotationEnabled) : settings.tokenRotationEnabled,
          referralCodeLength: body.referralCodeLength !== undefined ? Number(body.referralCodeLength) : settings.referralCodeLength,
          referralCodePrefix: body.referralCodePrefix !== undefined ? body.referralCodePrefix : settings.referralCodePrefix,
          appVersion: body.appVersion !== undefined ? body.appVersion : settings.appVersion,
          appDownloadUrl: body.appDownloadUrl !== undefined ? body.appDownloadUrl : settings.appDownloadUrl,
          appForceUpdate: body.appForceUpdate !== undefined ? Boolean(body.appForceUpdate) : settings.appForceUpdate,
          maintenanceMode: body.maintenanceMode !== undefined ? Boolean(body.maintenanceMode) : settings.maintenanceMode,
          maintenanceMessage: body.maintenanceMessage !== undefined ? body.maintenanceMessage : settings.maintenanceMessage,
          walletEnabled: body.walletEnabled !== undefined ? Boolean(body.walletEnabled) : settings.walletEnabled,
          adsEnabled: body.adsEnabled !== undefined ? Boolean(body.adsEnabled) : settings.adsEnabled,
        },
      });
    }
    return { success: true, data: settings };
  }

  // ---------------------------------------------------------------------------
  // USER MANAGEMENT
  // ---------------------------------------------------------------------------
  @Get('users/stats')
  async getUserStats() {
    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

    const [totalUsers, active24h, quarantined, watchTimeAgg] = await Promise.all([
      this.prisma.user.count(),
      this.prisma.session.count({
        where: { updatedAt: { gte: twentyFourHoursAgo } }
      }),
      this.prisma.user.count({ where: { isBanned: true } }),
      this.prisma.user.aggregate({ _avg: { totalWatchTime: true } })
    ]);

    return {
      success: true,
      data: {
        totalUsers,
        active24h,
        quarantined,
        avgWatchTime: watchTimeAgg._avg?.totalWatchTime || 0
      }
    };
  }

  @Get('users')
  async getUsers(
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: 'asc' | 'desc',
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    const take = limit ? Math.min(Number(limit), 10000) : 50;
    const skip = offset ? Number(offset) : 0;

    const where: any = {};
    if (search) {
      const s = search.trim();
      where.OR = [
        { name: { contains: s, mode: 'insensitive' } },
        { email: { contains: s, mode: 'insensitive' } },
        { phone: { contains: s } },
        { id: { equals: s } }
      ];
    }
    
    if (status === 'BANNED') {
      where.isBanned = true;
    } else if (status === 'ACTIVE') {
      where.isBanned = false;
    }

    let orderBy: any = { createdAt: 'desc' };
    const direction = sortOrder === 'asc' ? 'asc' : 'desc';

    if (sortBy === 'name') orderBy = { name: direction };
    else if (sortBy === 'email') orderBy = { email: direction };
    else if (sortBy === 'totalWatchTime') orderBy = { totalWatchTime: direction };
    else if (sortBy === 'createdAt') orderBy = { createdAt: direction };

    const [users, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        include: {
          wallet: true,
          _count: {
            select: {
              sessions: true,
              devices: true,
              watchSessions: true
            }
          },
          authLogs: {
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: { createdAt: true }
          }
        },
        orderBy,
        take,
        skip,
      }),
      this.prisma.user.count({ where })
    ]);

    return {
      success: true,
      data: users,
      meta: {
        total,
        limit: take,
        offset: skip
      }
    };
  }

  @Get('users/:id')
  async getUserById(@Param('id') id: string) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      include: {
        wallet: {
          include: {
            transactions: {
              orderBy: { createdAt: 'desc' },
              take: 10,
            }
          }
        },
        devices: {
          orderBy: { lastSeenAt: 'desc' },
        },
        sessions: {
          where: { status: 'ACTIVE' },
          orderBy: { createdAt: 'desc' },
          take: 5,
        },
        referralCodes: {
          where: { isActive: true },
          take: 1,
        },
        referralsMade: {
          include: {
            referee: { select: { id: true, name: true, phone: true, email: true } },
          },
          orderBy: { createdAt: 'desc' },
        },
        referralReceived: {
          include: {
            referrer: { select: { id: true, name: true, phone: true, email: true } },
          },
        },
        _count: {
          select: {
            sessions: true,
            devices: true,
            watchSessions: true,
          }
        },
        authLogs: {
          orderBy: { createdAt: 'desc' },
          take: 20,
        },
      },
    });

    if (!user) throw new NotFoundException(`User ${id} not found`);

    // Shape the referral data cleanly
    const referralStats = {
      myCode: user.referralCodes[0]?.code ?? null,
      referredBy: user.referralReceived
        ? {
            name: user.referralReceived.referrer?.name,
            phone: user.referralReceived.referrer?.phone,
            status: user.referralReceived.status,
            isSuspicious: user.referralReceived.isSuspicious,
            suspicionReason: user.referralReceived.suspicionReason,
          }
        : null,
      referralsMade: user.referralsMade.length,
      totalEarned: user.referralsMade.reduce((sum, r) => sum + (r.referrerReward ?? 0), 0),
      referrals: user.referralsMade,
    };

    return {
      success: true,
      data: {
        ...user,
        referral: referralStats,
        // Remove nested refs to avoid duplication in response
        referralCodes: undefined,
        referralsMade: undefined,
        referralReceived: undefined,
      },
    };
  }

  @Put('users/:id/ban')
  async toggleBan(@Param('id') id: string, @Body() data: { isBanned: boolean, reason?: string }) {
    const user = await this.prisma.user.update({
      where: { id },
      data: {
        isBanned: data.isBanned,
        banReason: data.reason || null
      }
    });

    if (data.isBanned) {
      // Force logout on ban
      await this.prisma.session.updateMany({
        where: { userId: id },
        data: { status: 'REVOKED' }
      });
    }

    return { success: true, data: user };
  }

  @Post('users/:id/reset')
  async resetAccount(@Param('id') id: string) {
    // Revoke all active sessions
    await this.prisma.session.updateMany({
      where: { userId: id, status: 'ACTIVE' },
      data: { status: 'REVOKED' }
    });

    return { success: true, message: 'All active sessions revoked. User will need to login again.' };
  }

  @Post('users/bulk-ban')
  async bulkBan(@Body() data: { userIds: string[], isBanned: boolean, reason?: string }) {
    await this.prisma.user.updateMany({
      where: { id: { in: data.userIds } },
      data: {
        isBanned: data.isBanned,
        banReason: data.reason || null
      }
    });

    if (data.isBanned) {
      // Force logout on ban for all
      await this.prisma.session.updateMany({
        where: { userId: { in: data.userIds } },
        data: { status: 'REVOKED' }
      });
    }

    return { success: true, message: `${data.userIds.length} users updated successfully.` };
  }

  @Post('users/bulk-reset')
  async bulkReset(@Body() data: { userIds: string[] }) {
    await this.prisma.session.updateMany({
      where: { userId: { in: data.userIds }, status: 'ACTIVE' },
      data: { status: 'REVOKED' }
    });

    return { success: true, message: `Active sessions revoked for ${data.userIds.length} users.` };
  }

  @Get('users/:id/activity')
  async getUserActivity(@Param('id') id: string) {
    const [watchHistory, loginLogs] = await Promise.all([
      this.prisma.watchSession.findMany({
        where: { userId: id },
        include: { media: { select: { title: true } } },
        orderBy: { lastSeenAt: 'desc' },
        take: 20
      }),
      this.prisma.authLog.findMany({
        where: { userId: id },
        orderBy: { createdAt: 'desc' },
        take: 20
      })
    ]);

    return {
      success: true,
      data: { watchHistory, loginLogs }
    };
  }

  @Get('media-health')
  async getMediaHealth() {
    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const [
      mediaSize, episodeSize, largeFiles, failedJobs,
      mediaCount, episodeCount, missingMedia, missingEpisodes, activeJobs
    ] = await Promise.all([
      this.prisma.media.aggregate({ _sum: { size: true } }),
      this.prisma.episode.aggregate({ _sum: { size: true } }),
      this.prisma.media.findMany({
        orderBy: { size: 'desc' },
        take: 15,
        select: { id: true, title: true, size: true, type: true, createdAt: true }
      }),
      (this.prisma as any).transcodingJob.count({ where: { status: 'FAILED' } }),
      this.prisma.media.count(),
      this.prisma.episode.count(),
      this.prisma.media.count({ 
        where: { 
          masterUrl: null, 
          type: 'MOVIE', 
          processingStatus: { in: ['UPLOAD_PENDING', 'UPLOADING'] }, 
          createdAt: { lt: twentyFourHoursAgo } 
        } 
      }),
      this.prisma.episode.count({ 
        where: { 
          masterUrl: null, 
          processingStatus: { in: ['UPLOAD_PENDING', 'UPLOADING'] }, 
          createdAt: { lt: twentyFourHoursAgo } 
        } 
      }),
      (this.prisma as any).transcodingJob.count({ where: { status: { in: ['UPLOADING', 'QUEUED', 'PROCESSING'] } } })
    ]);

    const movieTotalBytes = Number(mediaSize._sum?.size || 0);
    const episodeTotalBytes = Number(episodeSize._sum?.size || 0);
    const totalSize = movieTotalBytes + episodeTotalBytes;

    return {
      success: true,
      data: {
        totalSize,
        movieTotalBytes,
        episodeTotalBytes,
        mediaCount,
        episodeCount,
        totalObjects: mediaCount + episodeCount,
        largeFiles: largeFiles.map(f => ({ ...f, size: Number(f.size) })),
        failedUploads: failedJobs,
        missingMasterFiles: missingMedia + missingEpisodes,
        activeJobs
      }
    };
  }

  @Get('media/invalidate-preview')
  async getInvalidatePreview(@Query('hours') hoursStr?: string) {
    const hours = Math.max(1, parseInt(hoursStr || '24', 10) || 24);
    const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000);

    const [failedJobs, missingMedia, missingEpisodes] = await Promise.all([
      (this.prisma as any).transcodingJob.findMany({
        where: { status: 'FAILED' },
        select: { id: true, mediaId: true, episodeId: true, error: true, createdAt: true },
        take: 50
      }),
      this.prisma.media.findMany({
        where: { 
          masterUrl: null, 
          type: 'MOVIE', 
          processingStatus: { in: ['UPLOAD_PENDING', 'UPLOADING'] }, 
          createdAt: { lt: cutoff }, 
          isActive: true 
        },
        select: { id: true, title: true, processingStatus: true, createdAt: true },
        take: 50
      }),
      this.prisma.episode.findMany({
        where: { 
          masterUrl: null, 
          processingStatus: { in: ['UPLOAD_PENDING', 'UPLOADING'] }, 
          createdAt: { lt: cutoff } 
        },
        select: { id: true, title: true, processingStatus: true, createdAt: true, media: { select: { title: true } } },
        take: 50
      })
    ]);

    return {
      success: true,
      data: {
        hours,
        failedJobs,
        missingMedia,
        missingEpisodes
      }
    };
  }

  @Post('media/invalidate')
  async runMediaInvalidation(@Body() body?: { hours?: number }) {
    try {
      const hours = Math.max(1, Number(body?.hours || 24));
      const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000);
      
      let affectedMovies = 0;
      let affectedEpisodes = 0;
      let cancelledJobs = 0;

      await this.prisma.$transaction(async (tx) => {
        // Find media IDs to cancel jobs for
        const orphanMovies = await tx.media.findMany({
          where: { 
            masterUrl: null, 
            type: 'MOVIE', 
            processingStatus: { in: ['UPLOAD_PENDING', 'UPLOADING'] }, 
            createdAt: { lt: cutoff }, 
            isActive: true 
          },
          select: { id: true }
        });

        const orphanEpisodes = await tx.episode.findMany({
          where: { 
            masterUrl: null, 
            processingStatus: { in: ['UPLOAD_PENDING', 'UPLOADING'] }, 
            createdAt: { lt: cutoff } 
          },
          select: { id: true }
        });

        const movieIds = orphanMovies.map(m => m.id);
        const episodeIds = orphanEpisodes.map(e => e.id);

        // 1. Soft invalidate orphaned movies
        const mResult = await tx.media.updateMany({
          where: { id: { in: movieIds } },
          data: { isActive: false, processingStatus: 'FAILED', processingLog: 'Orphaned upload quarantined by admin.' }
        });
        affectedMovies = mResult.count;

        // 2. Soft invalidate orphaned episodes
        const eResult = await tx.episode.updateMany({
          where: { id: { in: episodeIds } },
          data: { processingStatus: 'FAILED', processingLog: 'Orphaned upload quarantined by admin.' }
        });
        affectedEpisodes = eResult.count;

        // 3. Mark any open transcoding jobs for these as FAILED
        if (movieIds.length > 0 || episodeIds.length > 0) {
          const jResult = await (tx as any).transcodingJob.updateMany({
            where: {
              OR: [
                { mediaId: { in: movieIds } },
                { episodeId: { in: episodeIds } }
              ],
              status: { in: ['UPLOAD_PENDING', 'QUEUED', 'PROCESSING'] }
            },
            data: { status: 'FAILED', error: 'Parent asset was quarantined as orphaned upload.' }
          });
          cancelledJobs = jResult.count;
        }
      });

      return { 
        success: true, 
        message: `Successfully quarantined ${affectedMovies} movie(s), ${affectedEpisodes} episode(s), and cleaned ${cancelledJobs} stuck job(s).`,
        data: { affectedMovies, affectedEpisodes, cancelledJobs }
      };
    } catch (error) {
      console.error('❌ [INVALIDATE_ERROR]', error);
      throw new InternalServerErrorException('Failed to safely invalidate media.');
    }
  }

  @Delete('users/:id')
  async deleteUser(@Param('id') id: string) {
    try {
      await this.prisma.$transaction(async (tx) => {
        // 1. Auth & Device cleanup
        await tx.session.deleteMany({ where: { userId: id } });
        await tx.device.deleteMany({ where: { userId: id } });
        await tx.otp.deleteMany({ where: { userId: id } });
        await tx.authLog.deleteMany({ where: { userId: id } });

        // 2. Wallet & Financial cleanup
        await tx.transaction.deleteMany({ where: { userId: id } });
        await tx.rewardLog.deleteMany({ where: { userId: id } });
        await tx.withdrawal.deleteMany({ where: { userId: id } });
        await tx.wallet.deleteMany({ where: { userId: id } });

        // 3. Referral Ecosystem cleanup
        await tx.referralActivity.deleteMany({ where: { userId: id } });

        const involvedReferrals = await tx.referral.findMany({
          where: { OR: [{ referrerId: id }, { refereeId: id }] },
          select: { id: true }
        });
        const refIds = involvedReferrals.map(r => r.id);

        if (refIds.length > 0) {
          await tx.referralRewardLog.deleteMany({ where: { referralId: { in: refIds } } });
          await tx.referral.deleteMany({ where: { id: { in: refIds } } });
        }

        await tx.referralCode.deleteMany({ where: { userId: id } });

        // 4. Media consumption cleanup
        await tx.watchSession.deleteMany({ where: { userId: id } });

        // 5. Final User Wipe
        await tx.user.delete({ where: { id } });
      });

      console.log(`🗑️ [ADMIN] User wiped from system: ${id}`);
      return { success: true, message: 'User and all related data purged.' };
    } catch (error) {
      console.error(`❌ [ADMIN_DELETE_ERROR] Failed to purge user ${id}:`, error);
      throw new InternalServerErrorException('Failed to purge user data');
    }
  }

  @Get('videos')
  async getVideos() {
    const videos = await this.prisma.media.findMany({
      include: { episodes: true },
      orderBy: { createdAt: 'desc' }
    });
    return { success: true, data: videos };
  }

  @Get('home-config')
  async getHomeConfig() {
    let config = await this.prisma.homeConfig.findUnique({
      where: { id: 'singleton' }
    });

    if (!config) {
      config = await this.prisma.homeConfig.create({
        data: { id: 'singleton' }
      });
    }

    return { success: true, data: config };
  }

  @Put('home-config')
  async updateHomeConfig(@Body() data: any) {
    const config = await this.prisma.homeConfig.upsert({
      where: { id: 'singleton' },
      update: data,
      create: { id: 'singleton', ...data }
    });
    return { success: true, data: config };
  }

  @Get('explore-config')
  async getExploreConfig() {
    let config = await this.prisma.exploreConfig.findUnique({
      where: { id: 'singleton' }
    });

    if (!config) {
      config = await this.prisma.exploreConfig.create({
        data: {
          id: 'singleton',
          rows: [
            { title: 'Action & Adrenaline', genre: 'Action' },
            { title: 'Midnight Horrors', genre: 'Horror' },
            { title: 'Emotional Dramas', genre: 'Drama' },
            { title: 'Binge-worthy Thrillers', genre: 'Thriller' },
            { title: 'Sci-Fi Explorations', genre: 'Sci-Fi' },
            { title: 'Documentary Collection', genre: 'Documentary' }
          ]
        }
      });
    }

    return { success: true, data: config };
  }

  @Put('explore-config')
  async updateExploreConfig(@Body() data: any) {
    const config = await this.prisma.exploreConfig.upsert({
      where: { id: 'singleton' },
      update: data,
      create: { id: 'singleton', ...data }
    });

    return { success: true, data: config };
  }
}
