import { Injectable, Logger, BadRequestException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma.service';

export interface VastCommercialPayload {
  mediaUrl: string;
  targetUrl: string;
  impressions: string[];
  tracking: Record<string, string[]>;
  duration: number;
  skipAfter: number;
  title: string;
  provider: 'EXOCLICK' | 'COMMERCIAL' | 'ADSTERRA' | string;
}

@Injectable()
export class AdService {
  private readonly logger = new Logger(AdService.name);

    // Dynamic pool of 6 diverse, verified, fast-loading HD commercial videos (W3C & AWS S3)
  private readonly commercialPool = [
    {
      id: 'comm-sintel',
      title: 'Cyber Heist • Action Thriller Spotlight',
      mediaUrl: 'https://media.w3.org/2010/05/sintel/trailer.mp4',
      targetUrl: 'https://omg10.com/4/11766191',
      ctaText: 'Stream Now',
      duration: 15,
      skipAfter: 5,
    },
    {
      id: 'comm-apex',
      title: 'Apex Legends • Exclusive Mobile Pass',
      mediaUrl: 'https://my-kuber-app-bucket.s3.ap-southeast-2.amazonaws.com/campaigns/c752c518-8704-4b7c-8d14-33495c3b8ba0.mp4',
      targetUrl: 'https://omg10.com/4/11766191',
      ctaText: 'Claim Bonus',
      duration: 15,
      skipAfter: 5,
    },
    {
      id: 'comm-bunny',
      title: 'Big Buck Bunny • 4K Animation Showcase',
      mediaUrl: 'https://media.w3.org/2010/05/bunny/trailer.mp4',
      targetUrl: 'https://omg10.com/4/11766191',
      ctaText: 'Watch Free',
      duration: 12,
      skipAfter: 4,
    },
    {
      id: 'comm-cinema300',
      title: 'Cinema 300 • High-Octane Action Blockbuster',
      mediaUrl: 'https://media.w3.org/2010/05/video/movie_300.mp4',
      targetUrl: 'https://omg10.com/4/11766191',
      ctaText: 'Explore Universe',
      duration: 10,
      skipAfter: 3,
    },
    {
      id: 'comm-speed',
      title: 'Speed Champions • Ultimate Supercar Challenge',
      mediaUrl: 'https://www.w3schools.com/html/mov_bbb.mp4',
      targetUrl: 'https://omg10.com/4/11766191',
      ctaText: 'Play Race',
      duration: 10,
      skipAfter: 4,
    },
    {
      id: 'comm-odyssey',
      title: 'Nature Odyssey 4K • Botanical Wonders',
      mediaUrl: 'https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4',
      targetUrl: 'https://omg10.com/4/11766191',
      ctaText: 'Discover More',
      duration: 6,
      skipAfter: 0,
    },
  ];

  // Multiple diverse Banner formats
  private readonly bannerPool = [
    {
      id: 'banner-streaming-pass',
      title: 'Kuber Ultra VIP Pass • 50% Off',
      type: 'BANNER',
      mediaUrl: 'https://images.unsplash.com/photo-1574375927938-d5a98e8ffe85?w=600',
      targetUrl: 'https://omg10.com/4/11766191',
      ctaText: 'Claim 50% Off',
      desc: 'Unlock 4K streaming, offline downloads and ad-free weekends.',
    },
    {
      id: 'banner-game-sponsor',
      title: 'Battle Royale 2026 • Free Starter Pack',
      type: 'BANNER',
      mediaUrl: 'https://images.unsplash.com/photo-1542751371-adc38448a05e?w=600',
      targetUrl: 'https://omg10.com/4/11766191',
      ctaText: 'Install & Play',
      desc: 'Join millions of players online and receive 500 gold coins instantly.',
    },
    {
      id: 'banner-partner-deal',
      title: 'Exclusive Partner Cash Rewards',
      type: 'BANNER',
      mediaUrl: 'https://images.unsplash.com/photo-1559526324-4b87b5e36e44?w=600',
      targetUrl: 'https://omg10.com/4/11766191',
      ctaText: 'Earn Cash',
      desc: 'Complete quick sponsored challenges and withdraw to UPI.',
    },
  ];

  // Multiple diverse Pause Popup formats
  private readonly popupPool = [
    {
      id: 'popup-special-deal',
      title: 'Special Partner Spotlight',
      type: 'POPUP',
      mediaUrl: 'https://images.unsplash.com/photo-1511512578047-dfb367046420?w=400',
      targetUrl: 'https://omg10.com/4/11766191',
      ctaText: 'Tap to Explore',
    },
    {
      id: 'popup-game-drop',
      title: 'Daily Mystery Loot Box',
      type: 'POPUP',
      mediaUrl: 'https://images.unsplash.com/photo-1538481199705-c710c4e965fc?w=400',
      targetUrl: 'https://omg10.com/4/11766191',
      ctaText: 'Open Gift',
    },
    {
      id: 'popup-spin-win',
      title: 'Spin & Win Real Cash Coins',
      type: 'POPUP',
      mediaUrl: 'https://images.unsplash.com/photo-1579621970563-ebec7560ff3e?w=400',
      targetUrl: 'https://omg10.com/4/11766191',
      ctaText: 'Spin Now',
    },
  ];

  // Multiple diverse Lower-Third Overlay formats
  private readonly overlayPool = [
    {
      id: 'overlay-partner-app',
      title: 'Featured Sponsor • Trending App',
      type: 'OVERLAY',
      mediaUrl: 'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=300',
      targetUrl: 'https://omg10.com/4/11766191',
      ctaText: 'Visit Sponsor',
    },
    {
      id: 'overlay-limited-offer',
      title: 'Flash Sale: 80% Off Today Only',
      type: 'OVERLAY',
      mediaUrl: 'https://images.unsplash.com/photo-1607604276583-eef5d076aa5f?w=300',
      targetUrl: 'https://omg10.com/4/11766191',
      ctaText: 'View Deal',
    },
  ];

  constructor(private readonly prisma: PrismaService) {}

  // --- VAST XML Parser (VAST 2.0 / 3.0 / 4.0) ---
  parseVastXml(xmlString: string): VastCommercialPayload | null {
    if (!xmlString || typeof xmlString !== 'string') return null;

    const clean = (str: string): string => {
      if (!str) return '';
      const cdata = str.match(/<!\[CDATA\[([\s\S]*?)\]\]>/i);
      if (cdata) return cdata[1].trim();
      return str.replace(/<[^>]+>/g, '').trim();
    };

    let mp4Media = '';
    const mediaRegex = /<MediaFile[^>]*type=["']video\/mp4["'][^>]*>([\s\S]*?)<\/MediaFile>/gi;
    let mMatch = mediaRegex.exec(xmlString);
    if (mMatch) {
      mp4Media = clean(mMatch[1]);
    } else {
      const fallbackMedia = /<MediaFile[^>]*>([\s\S]*?)<\/MediaFile>/i.exec(xmlString);
      if (fallbackMedia) mp4Media = clean(fallbackMedia[1]);
    }

    if (!mp4Media || !mp4Media.startsWith('http')) {
      return null;
    }

    let clickThrough = '';
    const clickMatch = xmlString.match(/<ClickThrough[^>]*>([\s\S]*?)<\/ClickThrough>/i);
    if (clickMatch) {
      clickThrough = clean(clickMatch[1]);
    }

    const impressions: string[] = [];
    const impRegex = /<Impression[^>]*>([\s\S]*?)<\/Impression>/gi;
    let iMatch;
    while ((iMatch = impRegex.exec(xmlString)) !== null) {
      const url = clean(iMatch[1]);
      if (url.startsWith('http')) impressions.push(url);
    }

    const tracking: Record<string, string[]> = {};
    const trackRegex = /<Tracking[^>]*event=["']([^"']+)["'][^>]*>([\s\S]*?)<\/Tracking>/gi;
    let tMatch;
    while ((tMatch = trackRegex.exec(xmlString)) !== null) {
      const ev = tMatch[1].trim();
      const url = clean(tMatch[2]);
      if (url.startsWith('http')) {
        if (!tracking[ev]) tracking[ev] = [];
        tracking[ev].push(url);
      }
    }

    let duration = 15;
    const durMatch = xmlString.match(/<Duration>([\s\S]*?)<\/Duration>/i);
    if (durMatch) {
      const parts = clean(durMatch[1]).split(':');
      if (parts.length === 3) {
        duration = parseInt(parts[0], 10) * 3600 + parseInt(parts[1], 10) * 60 + parseFloat(parts[2]);
      }
    }

    let skipAfter = 5;
    const skipMatch = xmlString.match(/skipoffset=["']([^"']+)["']/i);
    if (skipMatch) {
      const sStr = skipMatch[1].trim();
      if (sStr.includes(':')) {
        const parts = sStr.split(':');
        skipAfter = parseInt(parts[0], 10) * 3600 + parseInt(parts[1], 10) * 60 + parseFloat(parts[2]);
      } else if (sStr.endsWith('%')) {
        skipAfter = Math.round((parseInt(sStr) / 100) * duration);
      }
    }

    const titleMatch = xmlString.match(/<AdTitle[^>]*>([\s\S]*?)<\/AdTitle>/i);
    const title = titleMatch ? clean(titleMatch[1]) : 'ExoClick Commercial Sponsor';

    return {
      mediaUrl: mp4Media,
      targetUrl: clickThrough,
      impressions,
      tracking,
      duration: duration || 15,
      skipAfter: skipAfter !== undefined ? skipAfter : 5,
      title,
      provider: 'EXOCLICK',
    };
  }

    // --- Fetch Commercial from Adsterra or ExoClick VAST Feed ---
  async fetchVastCommercial(vastUrl?: string, providerName: string = 'ADSTERRA', clientIp?: string, clientUa?: string): Promise<VastCommercialPayload | null> {
    if (!vastUrl || !vastUrl.startsWith('http')) return null;

    try {
      // Replace standard VAST macros
      let resolvedUrl = vastUrl
        .replace(/\[RANDOM\]/gi, String(Math.floor(Math.random() * 1000000000)))
        .replace(/{random}/gi, String(Math.floor(Math.random() * 1000000000)))
        .replace(/\[TIMESTAMP\]/gi, String(Date.now()))
        .replace(/{timestamp}/gi, String(Date.now()))
        .replace(/\[PAGE_URL\]/gi, encodeURIComponent('https://kuber.app'))
        .replace(/\[IP\]/gi, clientIp || '103.21.125.1')
        .replace(/\[USER_AGENT\]/gi, encodeURIComponent(clientUa || 'Mozilla/5.0 (Linux; Android 14)'));

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 4500);

      const res = await fetch(resolvedUrl, {
        signal: controller.signal,
        headers: {
          'User-Agent': clientUa || 'Mozilla/5.0 (Linux; Android 14) KuberVideoPlayer/2.0',
          'Accept': 'application/xml, text/xml, */*',
          'X-Forwarded-For': clientIp || '103.21.125.1',
        },
      });
      clearTimeout(timeout);

      if (res.ok) {
        const xml = await res.text();
        const parsed = this.parseVastXml(xml);
        if (parsed && parsed.mediaUrl) {
          parsed.provider = providerName;
          this.logger.log(`[${providerName}] Successfully resolved live VAST commercial: ${parsed.title}`);
          return parsed;
        } else {
          this.logger.warn(`[${providerName}] VAST response contained 0 ads (Empty VAST / No Fill).`);
        }
      }
    } catch (err: any) {
      this.logger.warn(`[${providerName}] VAST request failed (${err.message}), using dynamic fallback commercial.`);
    }
    return null;
  }

  // --- Fetch Commercial from ExoClick VAST Feed (compatibility alias) ---
  async fetchExoClickCommercial(vastUrl?: string): Promise<VastCommercialPayload | null> {
    return this.fetchVastCommercial(vastUrl, 'EXOCLICK');
  }

  // --- Test VAST Tag from Admin Dashboard ---
  async testVastTag(vastUrl: string) {
    if (!vastUrl || !vastUrl.startsWith('http')) {
      return { success: false, message: 'Invalid URL. Must start with http:// or https://' };
    }

    try {
      const res = await fetch(vastUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Linux; Android 14) ExoClickVASTTester/1.0',
          'Accept': 'application/xml, text/xml, */*',
        },
      });

      if (!res.ok) {
        return { success: false, message: `HTTP ${res.status}: ${res.statusText}` };
      }

      const xml = await res.text();
      const parsed = this.parseVastXml(xml);

      if (!parsed) {
        return {
          success: false,
          message: 'VAST XML returned 0 video ads or missing MP4 media file (Empty VAST / No Fill).',
          rawXmlSnippet: xml.slice(0, 500),
        };
      }

      return {
        success: true,
        data: parsed,
      };
    } catch (err: any) {
      return { success: false, message: `Network error connecting to VAST server: ${err.message}` };
    }
  }

  // =========================================================================
  // --- CAMPAIGN MANAGEMENT CRUD & TELEMETRY ---
  // =========================================================================

  async getCampaigns(query?: { type?: string; status?: string; search?: string; page?: number; limit?: number }) {
    const page = Math.max(1, Number(query?.page || 1));
    const limit = Math.max(1, Math.min(250, Number(query?.limit || 50)));
    const skip = (page - 1) * limit;

    const where: any = {};
    if (query?.type && query.type !== 'ALL') {
      where.type = query.type;
    }
    if (query?.status && query.status !== 'ALL') {
      where.isActive = query.status === 'ACTIVE';
    }
    if (query?.search) {
      where.OR = [
        { title: { contains: query.search, mode: 'insensitive' } },
        { ctaText: { contains: query.search, mode: 'insensitive' } },
        { targetUrl: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const [total, data] = await Promise.all([
      this.prisma.adCampaign.count({ where }),
      this.prisma.adCampaign.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
    ]);

    const mapped = data.map((c) => {
      const ctr = c.viewsCount > 0 ? Number(((c.clicksCount / c.viewsCount) * 100).toFixed(2)) : 0;
      return {
        ...c,
        ctr,
      };
    });

    return {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      data: mapped,
    };
  }

  async getCampaignById(id: string) {
    const campaign = await this.prisma.adCampaign.findUnique({ where: { id } });
    if (!campaign) throw new NotFoundException(`Campaign ${id} not found`);
    const ctr = campaign.viewsCount > 0 ? Number(((campaign.clicksCount / campaign.viewsCount) * 100).toFixed(2)) : 0;
    return { ...campaign, ctr };
  }

  async createCampaign(data: {
    title: string;
    type: any;
    mediaUrl: string;
    targetUrl?: string;
    duration?: number;
    skipAfter?: number;
    midrollOffset?: number;
    targetCountries?: string[];
    targetGenres?: string[];
    startDate?: string;
    endDate?: string;
    maxViews?: number;
    ctaText?: string;
    rewardCoins?: number;
    isActive?: boolean;
  }) {
    if (!data.title || !data.type || !data.mediaUrl) {
      throw new BadRequestException('Title, type, and mediaUrl are required.');
    }

    return this.prisma.adCampaign.create({
      data: {
        title: data.title.trim(),
        type: data.type,
        mediaUrl: data.mediaUrl.trim(),
        targetUrl: data.targetUrl ? data.targetUrl.trim() : null,
        duration: data.duration !== undefined ? Number(data.duration) : 15,
        skipAfter: data.skipAfter !== undefined ? Number(data.skipAfter) : 5,
        midrollOffset: data.midrollOffset !== undefined ? Number(data.midrollOffset) : null,
        targetCountries: Array.isArray(data.targetCountries) ? data.targetCountries : [],
        targetGenres: Array.isArray(data.targetGenres) ? data.targetGenres : [],
        startDate: data.startDate ? new Date(data.startDate) : null,
        endDate: data.endDate ? new Date(data.endDate) : null,
        maxViews: data.maxViews !== undefined ? Number(data.maxViews) : null,
        ctaText: data.ctaText ? data.ctaText.trim() : 'Visit Sponsor',
        rewardCoins: data.rewardCoins !== undefined ? Math.max(0, Number(data.rewardCoins)) : 0,
        isActive: data.isActive !== undefined ? Boolean(data.isActive) : true,
      },
    });
  }

  async updateCampaign(id: string, data: any) {
    const existing = await this.prisma.adCampaign.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Campaign ${id} not found`);

    return this.prisma.adCampaign.update({
      where: { id },
      data: {
        ...(data.title && { title: data.title.trim() }),
        ...(data.type && { type: data.type }),
        ...(data.mediaUrl && { mediaUrl: data.mediaUrl.trim() }),
        ...(data.targetUrl !== undefined && { targetUrl: data.targetUrl ? data.targetUrl.trim() : null }),
        ...(data.duration !== undefined && { duration: Number(data.duration) }),
        ...(data.skipAfter !== undefined && { skipAfter: Number(data.skipAfter) }),
        ...(data.midrollOffset !== undefined && { midrollOffset: data.midrollOffset ? Number(data.midrollOffset) : null }),
        ...(data.targetCountries !== undefined && { targetCountries: data.targetCountries }),
        ...(data.targetGenres !== undefined && { targetGenres: data.targetGenres }),
        ...(data.startDate !== undefined && { startDate: data.startDate ? new Date(data.startDate) : null }),
        ...(data.endDate !== undefined && { endDate: data.endDate ? new Date(data.endDate) : null }),
        ...(data.maxViews !== undefined && { maxViews: data.maxViews ? Number(data.maxViews) : null }),
        ...(data.ctaText !== undefined && { ctaText: data.ctaText ? data.ctaText.trim() : 'Visit Sponsor' }),
        ...(data.rewardCoins !== undefined && { rewardCoins: Math.max(0, Number(data.rewardCoins)) }),
        ...(data.isActive !== undefined && { isActive: Boolean(data.isActive) }),
      },
    });
  }

  async toggleCampaign(id: string) {
    const existing = await this.prisma.adCampaign.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Campaign ${id} not found`);

    return this.prisma.adCampaign.update({
      where: { id },
      data: { isActive: !existing.isActive },
    });
  }

  async deleteCampaign(id: string) {
    const existing = await this.prisma.adCampaign.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Campaign ${id} not found`);

    return this.prisma.adCampaign.delete({ where: { id } });
  }

  async resetCampaignStats(id: string) {
    const existing = await this.prisma.adCampaign.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Campaign ${id} not found`);

    return this.prisma.adCampaign.update({
      where: { id },
      data: { viewsCount: 0, clicksCount: 0 },
    });
  }

  async getCampaignStats() {
    const [totalCampaigns, activeCampaigns, agg, rewardTransactions] = await Promise.all([
      this.prisma.adCampaign.count(),
      this.prisma.adCampaign.count({ where: { isActive: true } }),
      this.prisma.adCampaign.aggregate({
        _sum: {
          viewsCount: true,
          clicksCount: true,
          rewardCoins: true,
        },
      }),
      this.prisma.transaction.aggregate({
        where: {
          type: 'EARN',
          metadata: { path: ['type'], equals: 'AD_REWARD' },
        },
        _sum: {
          amount: true,
        },
        _count: {
          id: true,
        },
      }),
    ]);

    const totalViews = Number(agg._sum.viewsCount || 0);
    const totalClicks = Number(agg._sum.clicksCount || 0);
    const avgCtr = totalViews > 0 ? Number(((totalClicks / totalViews) * 100).toFixed(2)) : 0;
    const totalCoinsAwarded = Number(rewardTransactions._sum.amount || 0);
    const totalRewardsClaimed = Number(rewardTransactions._count.id || 0);

    return {
      totalCampaigns,
      activeCampaigns,
      totalViews,
      totalClicks,
      avgCtr,
      totalCoinsAwarded,
      totalRewardsClaimed,
    };
  }

  async getRewardPayoutLogs(limit = 20) {
    return this.prisma.transaction.findMany({
      where: {
        type: 'EARN',
        metadata: { path: ['type'], equals: 'AD_REWARD' },
      },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            phone: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  }

  // =========================================================================
  // --- DYNAMIC AD DELIVERY ENGINE ---
  // =========================================================================

  async getActiveCampaigns(country?: string, genre?: string) {
    const settings = await this.getGlobalSettings();

    if (!settings.adsEnabled) {
      return [];
    }

    const now = new Date();
    const smartlink = settings.monetagSmartlinkUrl || 'https://omg10.com/4/11766191';

    // 1. Fetch custom database campaigns
    const rawDbCampaigns = await this.prisma.adCampaign.findMany({
      where: {
        isActive: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    // Filter by targeting, impression cap, and dates
    const eligibleDbCampaigns = rawDbCampaigns.filter((c) => {
      if (c.maxViews && c.viewsCount >= c.maxViews) return false;
      if (c.startDate && new Date(c.startDate) > now) return false;
      if (c.endDate && new Date(c.endDate) < now) return false;
      if (c.targetCountries && c.targetCountries.length > 0 && country) {
        if (!c.targetCountries.includes(country) && !c.targetCountries.includes('ALL')) return false;
      }
      if (c.targetGenres && c.targetGenres.length > 0 && genre) {
        if (!c.targetGenres.includes(genre) && !c.targetGenres.includes('ALL')) return false;
      }
      return true;
    });

    const ads: any[] = [];

    // Group custom campaigns by type
    const dbByType: Record<string, any[]> = {};
    eligibleDbCampaigns.forEach((c) => {
      if (!dbByType[c.type]) dbByType[c.type] = [];
      dbByType[c.type].push({
        id: c.id,
        title: c.title,
        type: c.type,
        mediaUrl: c.mediaUrl,
        targetUrl: c.targetUrl || smartlink,
        duration: c.duration,
        skipAfter: c.skipAfter,
        midrollOffset: c.midrollOffset,
        rewardCoins: c.rewardCoins || 0,
        ctaText: c.ctaText || 'Visit Sponsor',
        provider: 'CAMPAIGN',
        impressions: [],
        tracking: {},
        isCustom: true,
        isActive: true,
      });
    });

    // 2. IN-FEED & HOME BANNERS
    if (settings.monetagBannerEnabled !== false) {
      if (dbByType['BANNER'] && dbByType['BANNER'].length > 0) {
        ads.push(...dbByType['BANNER']);
      } else {
        this.bannerPool.forEach((b) => {
          ads.push({
            id: b.id,
            title: b.title,
            type: 'BANNER',
            mediaUrl: b.mediaUrl,
            targetUrl: b.targetUrl || smartlink,
            ctaText: b.ctaText,
            desc: b.desc,
            rewardCoins: 0,
            provider: 'NETWORK',
            isActive: true,
          });
        });
      }
    }

    // 3. VIDEO COMMERCIALS (Pre-roll, Mid-roll, Post-roll, Bumper)
    if (settings.monetagVideoEnabled !== false) {
      // Pre-rolls: ALWAYS include all custom video campaigns first!
      if (dbByType['VIDEO_PREROLL'] && dbByType['VIDEO_PREROLL'].length > 0) {
        ads.push(...dbByType['VIDEO_PREROLL']);
      }
      if (dbByType['REWARDED_VIDEO'] && dbByType['REWARDED_VIDEO'].length > 0) {
        // Also allow custom Rewarded Video campaigns to play in pre-roll slots with coin rewards!
        ads.push(...dbByType['REWARDED_VIDEO']);
      }

      // If Adsterra VAST is configured, fetch live Adsterra commercial
      const adsterraVast = (settings as any).adsterraVastUrl 
        ? await this.fetchVastCommercial((settings as any).adsterraVastUrl, 'ADSTERRA') 
        : null;

      if (adsterraVast) {
        ads.push({
          id: 'adsterra-live-preroll',
          title: adsterraVast.title || 'Adsterra Video Sponsor',
          type: 'VIDEO_PREROLL',
          mediaUrl: adsterraVast.mediaUrl,
          targetUrl: adsterraVast.targetUrl || (settings as any).adsterraDirectLink || smartlink,
          duration: adsterraVast.duration,
          skipAfter: adsterraVast.skipAfter,
          ctaText: 'Learn More',
          rewardCoins: 0,
          provider: 'ADSTERRA',
          impressions: adsterraVast.impressions,
          tracking: adsterraVast.tracking,
          isActive: true,
        });
      }

      // If ExoClick VAST is configured and active, fetch live ExoClick commercial
      if (settings.exoclickVastUrl && settings.exoclickVastUrl.startsWith('http')) {
        const exoVast = await this.fetchVastCommercial(settings.exoclickVastUrl, 'EXOCLICK');
        if (exoVast) {
          ads.push({
            id: 'exoclick-live-preroll',
            title: exoVast.title || 'ExoClick Video Sponsor',
            type: 'VIDEO_PREROLL',
            mediaUrl: exoVast.mediaUrl,
            targetUrl: exoVast.targetUrl || smartlink,
            duration: exoVast.duration,
            skipAfter: exoVast.skipAfter,
            ctaText: 'Visit Sponsor',
            rewardCoins: 0,
            provider: 'EXOCLICK',
            impressions: exoVast.impressions,
            tracking: exoVast.tracking,
            isActive: true,
          });
        }
      }

      // Always populate diverse rotating fallback commercials (6 verified HD MP4s)
      this.commercialPool.forEach((comm) => {
        ads.push({
          id: `preroll-${comm.id}`,
          title: comm.title,
          type: 'VIDEO_PREROLL',
          mediaUrl: comm.mediaUrl,
          targetUrl: (settings as any).adsterraDirectLink || comm.targetUrl || smartlink,
          duration: comm.duration,
          skipAfter: comm.skipAfter,
          ctaText: comm.ctaText || 'Visit Sponsor',
          rewardCoins: 0,
          provider: (settings as any).videoAdProvider || 'ADSTERRA',
          impressions: [],
          tracking: {},
          isActive: true,
        });
      });

      // Mid-rolls
      if (dbByType['VIDEO_MIDROLL'] && dbByType['VIDEO_MIDROLL'].length > 0) {
        ads.push(...dbByType['VIDEO_MIDROLL']);
      }
      // Diverse rotating mid-rolls from verified pool
      this.commercialPool.slice(1, 4).forEach((comm) => {
        ads.push({
          id: `midroll-${comm.id}`,
          title: comm.title,
          type: 'VIDEO_MIDROLL',
          mediaUrl: comm.mediaUrl,
          targetUrl: (settings as any).adsterraDirectLink || comm.targetUrl || smartlink,
          duration: comm.duration,
          skipAfter: comm.skipAfter,
          ctaText: comm.ctaText || 'Learn More',
          rewardCoins: 0,
          provider: 'ADSTERRA',
          impressions: [],
          tracking: {},
          isActive: true,
        });
      });

      // Post-rolls
      if (dbByType['VIDEO_POSTROLL'] && dbByType['VIDEO_POSTROLL'].length > 0) {
        ads.push(...dbByType['VIDEO_POSTROLL']);
      } else {
        this.commercialPool.slice(2).forEach((comm) => {
          ads.push({
            id: `postroll-${comm.id}`,
            title: comm.title,
            type: 'VIDEO_POSTROLL',
            mediaUrl: comm.mediaUrl,
            targetUrl: comm.targetUrl || smartlink,
            duration: comm.duration,
            skipAfter: comm.skipAfter,
            ctaText: comm.ctaText || 'Explore',
            rewardCoins: 0,
            provider: 'COMMERCIAL',
            impressions: [],
            tracking: {},
            isActive: true,
          });
        });
      }

      // Bumpers
      if (dbByType['VIDEO_BUMPER'] && dbByType['VIDEO_BUMPER'].length > 0) {
        ads.push(...dbByType['VIDEO_BUMPER']);
      } else {
        ads.push({
          id: 'bumper-spotlight',
          title: 'Special Spotlight Commercial',
          type: 'VIDEO_BUMPER',
          mediaUrl: 'https://test-videos.co.uk/vids/jellyfish/mp4/h264/720/Jellyfish_720_10s_1MB.mp4',
          targetUrl: smartlink,
          duration: 6,
          skipAfter: 0,
          rewardCoins: 0,
          ctaText: 'View Sponsor',
          provider: 'COMMERCIAL',
          impressions: [],
          tracking: {},
          isActive: true,
        });
      }
    }

    // 4. PAUSE POPUPS
    if (settings.monetagPopupEnabled !== false) {
      if (dbByType['POPUP'] && dbByType['POPUP'].length > 0) {
        ads.push(...dbByType['POPUP']);
      } else {
        this.popupPool.forEach((p) => {
          ads.push({
            id: p.id,
            title: p.title,
            type: 'POPUP',
            mediaUrl: p.mediaUrl,
            targetUrl: p.targetUrl || smartlink,
            ctaText: p.ctaText,
            rewardCoins: 0,
            isActive: true,
          });
        });
      }
    }

    // 5. LOWER-THIRD OVERLAYS
    if (settings.monetagPopupEnabled !== false) {
      if (dbByType['OVERLAY'] && dbByType['OVERLAY'].length > 0) {
        ads.push(...dbByType['OVERLAY']);
      } else {
        this.overlayPool.forEach((o) => {
          ads.push({
            id: o.id,
            title: o.title,
            type: 'OVERLAY',
            mediaUrl: o.mediaUrl,
            targetUrl: o.targetUrl || smartlink,
            ctaText: o.ctaText,
            rewardCoins: 0,
            isActive: true,
          });
        });
      }
    }

    // 6. REWARDED VIDEO COMMERCIALS
    if (settings.monetagRewardEnabled !== false) {
      if (dbByType['REWARDED_VIDEO'] && dbByType['REWARDED_VIDEO'].length > 0) {
        ads.push(...dbByType['REWARDED_VIDEO']);
      } else {
        const defaultCoins = (settings as any).defaultRewardCoins || 25;
        ads.push({
          id: 'reward-slot',
          title: `Watch Commercial & Win ${defaultCoins} Coins`,
          type: 'REWARDED_VIDEO',
          mediaUrl: 'https://media.w3.org/2010/05/sintel/trailer.mp4',
          targetUrl: smartlink,
          duration: 15,
          skipAfter: 0,
          rewardCoins: defaultCoins,
          ctaText: 'Claim Reward',
          isActive: true,
        });
      }
    }

    return ads;
  }

  async incrementImpressions(id: string) {
    // If it's a DB campaign, increment in PostgreSQL
    const campaign = await this.prisma.adCampaign.findUnique({ where: { id } }).catch(() => null);
    if (campaign) {
      const updated = await this.prisma.adCampaign.update({
        where: { id },
        data: { viewsCount: { increment: 1 } },
      });
      return { id, viewsCount: updated.viewsCount, timestamp: new Date() };
    }
    return { id, viewsCount: 1, timestamp: new Date() };
  }

  async incrementClicks(id: string) {
    const campaign = await this.prisma.adCampaign.findUnique({ where: { id } }).catch(() => null);
    if (campaign) {
      const updated = await this.prisma.adCampaign.update({
        where: { id },
        data: { clicksCount: { increment: 1 } },
      });
      return { id, clicksCount: updated.clicksCount, timestamp: new Date() };
    }
    return { id, clicksCount: 1, timestamp: new Date() };
  }

  async pingBeacon(url: string) {
    if (!url || !url.startsWith('http')) return false;
    try {
      fetch(url, { method: 'GET', headers: { 'User-Agent': 'Mozilla/5.0 ExoClickBeacon/1.0' } }).catch(() => {});
      return true;
    } catch {
      return false;
    }
  }

  async getGlobalSettings() {
    let settings = await this.prisma.adSettings.findUnique({
      where: { id: 'singleton' },
    });

    if (!settings) {
      settings = await this.prisma.adSettings.create({
        data: {
          id: 'singleton',
          adsEnabled: true,
          midrollInterval: 300,
          maxAdsPerVideo: 3,
          maxPrerollAds: 1,
          maxMidrollAds: 1,
          maxPostrollAds: 1,
          adCooldownSeconds: 0,
          maxDailyAdRewards: 5,
          defaultRewardCoins: 25,
          campaignPriority: 'CUSTOM_FIRST',
          adProvider: 'EXOCLICK',
          videoAdProvider: 'EXOCLICK',
          exoclickVastUrl: 'https://s.magsrv.com/v1/vast.php?idz=6025538',
          monetagSmartlinkUrl: 'https://omg10.com/4/11766191',
          monetagBannerEnabled: true,
          monetagVideoEnabled: true,
          monetagPopupEnabled: true,
          monetagRewardEnabled: true,
          manualOverridePriority: false,
        } as any,
      });
    }

    return settings;
  }

  async updateGlobalSettings(data: {
    adsEnabled?: boolean;
    midrollInterval?: number;
    maxAdsPerVideo?: number;
    maxPrerollAds?: number;
    maxMidrollAds?: number;
    maxPostrollAds?: number;
    adCooldownSeconds?: number;
    maxDailyAdRewards?: number;
    defaultRewardCoins?: number;
    campaignPriority?: string;
    adProvider?: string;
    videoAdProvider?: string;
    exoclickVastUrl?: string;
    adsterraVastUrl?: string;
    adsterraDirectLink?: string;
    adsterraBannerEnabled?: boolean;
    adsterraVideoEnabled?: boolean;
    monetagSmartlinkUrl?: string;
    monetagBannerEnabled?: boolean;
    monetagVideoEnabled?: boolean;
    monetagPopupEnabled?: boolean;
    monetagRewardEnabled?: boolean;
  }) {
    return this.prisma.adSettings.upsert({
      where: { id: 'singleton' },
      update: {
        ...data,
      },
      create: {
        id: 'singleton',
        ...data,
      } as any,
    });
  }

  // =========================================================================
  // --- REWARD CLAIMING WITH DYNAMIC COINS & RATE LIMITING ---
  // =========================================================================

  async claimRewardedAd(id: string, userId: string, movieTitle?: string) {
    const settings = await this.getGlobalSettings();

    // 1. Check daily claim cap
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const dailyClaimsCount = await this.prisma.transaction.count({
      where: {
        userId,
        type: 'EARN',
        createdAt: { gte: todayStart },
        metadata: { path: ['type'], equals: 'AD_REWARD' },
      },
    });

    if (dailyClaimsCount >= settings.maxDailyAdRewards) {
      throw new BadRequestException(`Daily ad reward limit of ${settings.maxDailyAdRewards} reached. Come back tomorrow!`);
    }

    // 2. Identify the campaign and determine exact coin amount
    let rewardAmount = (settings as any).defaultRewardCoins || 25;
    let campaignTitle = 'Rewarded Commercial Watched';

    const campaign = await this.prisma.adCampaign.findUnique({ where: { id } }).catch(() => null);
    if (campaign) {
      campaignTitle = campaign.title;
      if (campaign.rewardCoins && campaign.rewardCoins > 0) {
        rewardAmount = campaign.rewardCoins;
      }
      // Record view in campaign stats
      await this.prisma.adCampaign.update({
        where: { id },
        data: { viewsCount: { increment: 1 } },
      }).catch(() => {});
    }

    // 3. Atomically update wallet and generate transaction log
    return this.prisma.$transaction(async (tx) => {
      let wallet = await tx.wallet.findUnique({
        where: { userId },
      });

      if (!wallet) {
        wallet = await tx.wallet.create({
          data: { userId, balance: 0 },
        });
      }

      const updatedWallet = await tx.wallet.update({
        where: { id: wallet.id },
        data: { balance: { increment: rewardAmount } },
      });

      await tx.transaction.create({
        data: {
          walletId: wallet.id,
          userId,
          type: 'EARN',
          status: 'SUCCESS',
          amount: rewardAmount,
          balanceAfter: updatedWallet.balance,
          referenceId: id,
          metadata: {
            type: 'AD_REWARD',
            adId: id,
            adTitle: campaignTitle,
            coins: rewardAmount,
            movieTitle: movieTitle || undefined,
            claimedAt: new Date().toISOString(),
          },
        },
      });

      return {
        balance: updatedWallet.balance,
        earned: rewardAmount,
        campaignTitle,
        dailyClaimsRemaining: Math.max(0, settings.maxDailyAdRewards - (dailyClaimsCount + 1)),
      };
    });
  }
}
