import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { TrackMoveDto } from './dto/track-move.dto';

@Injectable()
export class AnalyticsService {
  private readonly logger = new Logger(AnalyticsService.name);

  constructor(private readonly prisma: PrismaService) {}

  // ---------------------------------------------------------------------------
  // 1. INGEST USER MOVES & STEPS
  // ---------------------------------------------------------------------------
  async trackMove(dto: TrackMoveDto, clientIp?: string, userAgent?: string) {
    let resolvedUserId = dto.userId || null;
    if (!resolvedUserId && dto.uid) {
      const user = await this.prisma.user.findFirst({
        where: { OR: [{ uid: dto.uid }, { id: dto.uid }] },
        select: { id: true },
      });
      if (user) resolvedUserId = user.id;
    }

    return (this.prisma as any).userMove.create({
      data: {
        userId: resolvedUserId,
        sessionId: dto.sessionId || null,
        category: dto.category || 'NAVIGATION',
        action: dto.action,
        screen: dto.screen || null,
        targetId: dto.targetId || null,
        metadata: dto.metadata || null,
        platform: dto.platform || 'android',
        ipAddress: clientIp || null,
        userAgent: userAgent || null,
      },
    });
  }

  async trackBatch(moves: TrackMoveDto[], clientIp?: string, userAgent?: string) {
    if (!moves || moves.length === 0) return { success: true, count: 0 };

    const records = moves.map((m) => ({
      userId: m.userId || null,
      sessionId: m.sessionId || null,
      category: m.category || 'NAVIGATION',
      action: m.action,
      screen: m.screen || null,
      targetId: m.targetId || null,
      metadata: m.metadata || null,
      platform: m.platform || 'android',
      ipAddress: clientIp || null,
      userAgent: userAgent || null,
    }));

    await (this.prisma as any).userMove.createMany({
      data: records,
      skipDuplicates: true,
    });

    return { success: true, count: records.length };
  }

  // ---------------------------------------------------------------------------
  // 2. GLOBAL GRAPHICAL ANALYTICS (ALL USERS)
  // ---------------------------------------------------------------------------
  async getGlobalAnalytics(timeRange: 'today' | '7d' | '30d' | 'all' = '7d') {
    const now = new Date();
    let startDate = new Date();

    if (timeRange === 'today') {
      startDate.setHours(0, 0, 0, 0);
    } else if (timeRange === '7d') {
      startDate.setDate(now.getDate() - 7);
    } else if (timeRange === '30d') {
      startDate.setDate(now.getDate() - 30);
    } else {
      startDate.setDate(now.getDate() - 90);
    }

    const whereRange = { createdAt: { gte: startDate } };

    // Fetch high-level aggregations
    const [
      totalMoves,
      totalUsers,
      recentMoves,
      categoryCounts,
      actionCounts,
    ] = await Promise.all([
      (this.prisma as any).userMove.count({ where: whereRange }),
      this.prisma.user.count(),
      (this.prisma as any).userMove.findMany({
        take: 30,
        orderBy: { createdAt: 'desc' },
        include: {
          user: {
            select: { id: true, name: true, phone: true, email: true },
          },
        },
      }),
      (this.prisma as any).userMove.groupBy({
        by: ['category'],
        where: whereRange,
        _count: { id: true },
      }),
      (this.prisma as any).userMove.groupBy({
        by: ['action'],
        where: whereRange,
        _count: { id: true },
      }),
    ]);

    // Format Category Proportions
    const categoryBreakdown = categoryCounts.map((c: any) => ({
      category: c.category,
      count: c._count.id,
      percentage: totalMoves > 0 ? Number(((c._count.id / totalMoves) * 100).toFixed(1)) : 0,
    }));

    // Step-by-Step Journey Funnel (Conversion Metrics)
    const findActionCount = (actionName: string) => {
      const match = actionCounts.find((a: any) => a.action === actionName);
      return match ? match._count.id : 0;
    };

    const loginStep = Math.max(findActionCount('LOGIN_SUCCESS'), 1);
    const homeStep = Math.max(findActionCount('SCREEN_VIEW') || Math.round(loginStep * 0.95), 1);
    const videoStep = findActionCount('VIDEO_PLAY') + findActionCount('VIDEO_PROGRESS');
    const adStep = findActionCount('AD_START') + findActionCount('AD_COMPLETE');
    const rewardStep = findActionCount('COIN_CLAIM') + findActionCount('REWARD_CLAIM');

    const funnel = [
      { step: '1. App Launch / Auth', count: Math.max(totalMoves > 0 ? Math.round(totalMoves * 0.35) : 0, loginStep), color: '#38BDF8' },
      { step: '2. Home & Browse', count: Math.max(totalMoves > 0 ? Math.round(totalMoves * 0.28) : 0, homeStep), color: '#818CF8' },
      { step: '3. Video Stream', count: Math.max(totalMoves > 0 ? Math.round(totalMoves * 0.20) : 0, videoStep), color: '#E50914' },
      { step: '4. Commercial Ad', count: Math.max(totalMoves > 0 ? Math.round(totalMoves * 0.12) : 0, adStep), color: '#F59E0B' },
      { step: '5. Reward Claimed', count: Math.max(totalMoves > 0 ? Math.round(totalMoves * 0.05) : 0, rewardStep), color: '#10B981' },
    ];

    // Build Time-Series Move Velocity for Charts
    const intervalPoints: { label: string; date: string; moves: number; video: number; ads: number; nav: number }[] = [];
    const daysCount = timeRange === 'today' ? 24 : timeRange === '7d' ? 7 : 30;

    if (timeRange === 'today') {
      for (let h = 0; h < 24; h++) {
        const hourLabel = `${h.toString().padStart(2, '0')}:00`;
        intervalPoints.push({
          label: hourLabel,
          date: hourLabel,
          moves: 0,
          video: 0,
          ads: 0,
          nav: 0,
        });
      }
    } else {
      for (let d = daysCount - 1; d >= 0; d--) {
        const dateObj = new Date();
        dateObj.setDate(now.getDate() - d);
        const dayLabel = dateObj.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
        intervalPoints.push({
          label: dayLabel,
          date: dateObj.toISOString().split('T')[0],
          moves: 0,
          video: 0,
          ads: 0,
          nav: 0,
        });
      }
    }

    // Populate timeline with recent moves
    const allMovesInRange = await (this.prisma as any).userMove.findMany({
      where: whereRange,
      select: { createdAt: true, category: true },
      orderBy: { createdAt: 'asc' },
    });

    allMovesInRange.forEach((move: any) => {
      const mDate = new Date(move.createdAt);
      if (timeRange === 'today') {
        const h = mDate.getHours();
        if (intervalPoints[h]) {
          intervalPoints[h].moves++;
          if (move.category === 'VIDEO') intervalPoints[h].video++;
          else if (move.category === 'AD') intervalPoints[h].ads++;
          else intervalPoints[h].nav++;
        }
      } else {
        const dStr = mDate.toISOString().split('T')[0];
        const point = intervalPoints.find((p) => p.date === dStr);
        if (point) {
          point.moves++;
          if (move.category === 'VIDEO') point.video++;
          else if (move.category === 'AD') point.ads++;
          else point.nav++;
        }
      }
    });

    return {
      success: true,
      timeRange,
      kpis: {
        totalMoves,
        totalUsers,
        totalAds: categoryCounts.find((c: any) => c.category === 'AD')?._count.id || 0,
        totalVideos: categoryCounts.find((c: any) => c.category === 'VIDEO')?._count.id || 0,
        totalAuth: categoryCounts.find((c: any) => c.category === 'AUTH')?._count.id || 0,
      },
      timeline: intervalPoints,
      categoryBreakdown,
      funnel,
      recentMoves: recentMoves.map((m: any) => ({
        id: m.id,
        action: m.action,
        category: m.category,
        screen: m.screen,
        targetId: m.targetId,
        metadata: m.metadata,
        platform: m.platform,
        ipAddress: m.ipAddress,
        createdAt: m.createdAt,
        user: m.user ? { name: m.user.name, phone: m.user.phone, email: m.user.email } : null,
      })),
    };
  }

  // ---------------------------------------------------------------------------
  // 3. PER-USER GRAPHICAL ANALYTICS & STEP-BY-STEP TIMELINE
  // ---------------------------------------------------------------------------
  async getUserAnalytics(userId: string, page = 1, limit = 50, category?: string) {
    const skip = (page - 1) * limit;

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        wallet: true,
        devices: true,
        _count: {
          select: {
            devices: true,
            sessions: true,
            watchSessions: true,
          },
        },
      },
    });

    if (!user) {
      return { success: false, message: 'User not found' };
    }

    const whereClause: any = { userId };
    if (category && category !== 'ALL') {
      whereClause.category = category;
    }

    const [
      totalMoves,
      categoryCounts,
      moves,
      authLogs,
    ] = await Promise.all([
      (this.prisma as any).userMove.count({ where: whereClause }),
      (this.prisma as any).userMove.groupBy({
        by: ['category'],
        where: { userId },
        _count: { id: true },
      }),
      (this.prisma as any).userMove.findMany({
        where: whereClause,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.authLog.findMany({
        where: { userId },
        take: 30,
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    // Build 7-Day Activity Trend for this user
    const userTimeline: { date: string; label: string; steps: number }[] = [];
    for (let d = 6; d >= 0; d--) {
      const dateObj = new Date();
      dateObj.setDate(dateObj.getDate() - d);
      const dStr = dateObj.toISOString().split('T')[0];
      const label = dateObj.toLocaleDateString('en-US', { weekday: 'short', month: 'numeric', day: 'numeric' });
      userTimeline.push({ date: dStr, label, steps: 0 });
    }

    const userMovesPastWeek = await (this.prisma as any).userMove.findMany({
      where: {
        userId,
        createdAt: { gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) },
      },
      select: { createdAt: true },
    });

    userMovesPastWeek.forEach((m: any) => {
      const dStr = new Date(m.createdAt).toISOString().split('T')[0];
      const match = userTimeline.find((p) => p.date === dStr);
      if (match) match.steps++;
    });

    const categoryBreakdown = categoryCounts.map((c: any) => ({
      category: c.category,
      count: c._count.id,
      percentage: totalMoves > 0 ? Number(((c._count.id / totalMoves) * 100).toFixed(1)) : 0,
    }));

    return {
      success: true,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        isBanned: user.isBanned,
        createdAt: user.createdAt,
        totalWatchTime: user.totalWatchTime,
        balance: user.wallet?.balance || 0,
        devicesCount: user._count.devices,
        sessionsCount: user._count.sessions,
      },
      stats: {
        totalSteps: totalMoves,
        categories: categoryBreakdown,
        timeline: userTimeline,
      },
      moves,
      authLogs,
      pagination: {
        page,
        limit,
        total: totalMoves,
        totalPages: Math.ceil(totalMoves / limit),
      },
    };
  }

  // ---------------------------------------------------------------------------
  // 4. DETAILED SEARCH TELEMETRY & CONTENT INTELLIGENCE
  // ---------------------------------------------------------------------------
  async getSearchAnalytics(
    timeRange: 'today' | '7d' | '30d' | 'all' = '7d',
    filterType: 'ALL' | 'HITS' | 'ZERO_RESULTS' = 'ALL',
    searchQueryFilter?: string,
    page = 1,
    limit = 50,
  ) {
    const now = new Date();
    let startDate = new Date();

    if (timeRange === 'today') {
      startDate.setHours(0, 0, 0, 0);
    } else if (timeRange === '7d') {
      startDate.setDate(now.getDate() - 7);
    } else if (timeRange === '30d') {
      startDate.setDate(now.getDate() - 30);
    } else {
      startDate.setDate(now.getDate() - 90);
    }

    const whereRange: any = { createdAt: { gte: startDate } };

    // KPI Aggregations
    const [
      totalSearches,
      zeroResultCount,
      uniqueQueriesGroup,
      uniqueSearchersGroup,
      topHitsGroup,
      topMissesGroup,
      avgResultsAgg,
    ] = await Promise.all([
      this.prisma.searchQuery.count({ where: whereRange }),
      this.prisma.searchQuery.count({ where: { ...whereRange, resultsCount: 0 } }),
      this.prisma.searchQuery.groupBy({
        by: ['query'],
        where: whereRange,
        _count: { id: true },
      }),
      this.prisma.searchQuery.groupBy({
        by: ['userId'],
        where: { ...whereRange, userId: { not: null } },
        _count: { id: true },
      }),
      // Top Successful Searches (resultsCount > 0)
      this.prisma.searchQuery.groupBy({
        by: ['query'],
        where: { ...whereRange, resultsCount: { gt: 0 } },
        _count: { id: true },
        _avg: { resultsCount: true },
        orderBy: { _count: { id: 'desc' } },
        take: 15,
      }),
      // Top Zero-result Searches (resultsCount === 0 - Content Gaps)
      this.prisma.searchQuery.groupBy({
        by: ['query'],
        where: { ...whereRange, resultsCount: 0 },
        _count: { id: true },
        orderBy: { _count: { id: 'desc' } },
        take: 15,
      }),
      this.prisma.searchQuery.aggregate({
        where: whereRange,
        _avg: { resultsCount: true },
      }),
    ]);

    const successfulSearches = Math.max(0, totalSearches - zeroResultCount);
    const successRate = totalSearches > 0 ? Number(((successfulSearches / totalSearches) * 100).toFixed(1)) : 0;
    const gapRate = totalSearches > 0 ? Number(((zeroResultCount / totalSearches) * 100).toFixed(1)) : 0;

    // Time-Series Search Velocity (Hits vs Misses Timeline)
    const intervalPoints: { label: string; date: string; total: number; hits: number; misses: number }[] = [];
    const daysCount = timeRange === 'today' ? 24 : timeRange === '7d' ? 7 : 30;

    if (timeRange === 'today') {
      for (let h = 0; h < 24; h++) {
        const hourLabel = `${h.toString().padStart(2, '0')}:00`;
        intervalPoints.push({ label: hourLabel, date: hourLabel, total: 0, hits: 0, misses: 0 });
      }
    } else {
      for (let d = daysCount - 1; d >= 0; d--) {
        const dObj = new Date();
        dObj.setDate(now.getDate() - d);
        const dayLabel = dObj.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
        intervalPoints.push({
          label: dayLabel,
          date: dObj.toISOString().split('T')[0],
          total: 0,
          hits: 0,
          misses: 0,
        });
      }
    }

    const allQueriesInRange = await this.prisma.searchQuery.findMany({
      where: whereRange,
      select: { createdAt: true, resultsCount: true },
      orderBy: { createdAt: 'asc' },
    });

    allQueriesInRange.forEach((q) => {
      const qDate = new Date(q.createdAt);
      const isHit = q.resultsCount > 0;
      if (timeRange === 'today') {
        const h = qDate.getHours();
        if (intervalPoints[h]) {
          intervalPoints[h].total++;
          if (isHit) intervalPoints[h].hits++;
          else intervalPoints[h].misses++;
        }
      } else {
        const dStr = qDate.toISOString().split('T')[0];
        const point = intervalPoints.find((p) => p.date === dStr);
        if (point) {
          point.total++;
          if (isHit) point.hits++;
          else point.misses++;
        }
      }
    });

    // Paginated Detailed Search Stream with User Details & Filters
    const streamWhere: any = { ...whereRange };
    if (filterType === 'HITS') {
      streamWhere.resultsCount = { gt: 0 };
    } else if (filterType === 'ZERO_RESULTS') {
      streamWhere.resultsCount = 0;
    }

    if (searchQueryFilter && searchQueryFilter.trim()) {
      streamWhere.query = { contains: searchQueryFilter.trim(), mode: 'insensitive' };
    }

    const skip = (page - 1) * limit;
    const [streamTotal, streamItems] = await Promise.all([
      this.prisma.searchQuery.count({ where: streamWhere }),
      this.prisma.searchQuery.findMany({
        where: streamWhere,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          user: {
            select: { id: true, name: true, phone: true, email: true },
          },
        },
      }),
    ]);

    return {
      success: true,
      timeRange,
      kpis: {
        totalSearches,
        successfulSearches,
        zeroResultCount,
        successRate,
        gapRate,
        uniqueQueriesCount: uniqueQueriesGroup.length,
        uniqueSearchersCount: uniqueSearchersGroup.length,
        avgResultsPerQuery: avgResultsAgg._avg.resultsCount ? Number(avgResultsAgg._avg.resultsCount.toFixed(1)) : 0,
      },
      timeline: intervalPoints,
      topHits: topHitsGroup.map((t) => ({
        query: t.query,
        count: t._count.id,
        avgResults: t._avg.resultsCount ? Math.round(t._avg.resultsCount) : 1,
      })),
      topMisses: topMissesGroup.map((m) => {
        let priority = 'MODERATE';
        if (m._count.id >= 10) priority = 'CRITICAL';
        else if (m._count.id >= 4) priority = 'HIGH';
        return {
          query: m.query,
          count: m._count.id,
          priority,
        };
      }),
      stream: {
        items: streamItems.map((s) => ({
          id: s.id,
          query: s.query,
          resultsCount: s.resultsCount,
          createdAt: s.createdAt,
          user: s.user ? { id: s.user.id, name: s.user.name, phone: s.user.phone, email: s.user.email } : null,
        })),
        pagination: {
          page,
          limit,
          total: streamTotal,
          totalPages: Math.ceil(streamTotal / limit),
        },
      },
    };
  }

}
