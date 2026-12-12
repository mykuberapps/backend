import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { S3Service } from '../s3/s3.service';
import { ReferralService } from '../admin/referral.service';
import ffmpeg from 'fluent-ffmpeg';
import geoip from 'geoip-lite';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';

const ffmpegInstaller = require('@ffmpeg-installer/ffmpeg');
const ffprobeInstaller = require('@ffprobe-installer/ffprobe');
ffmpeg.setFfmpegPath(ffmpegInstaller.path);
ffmpeg.setFfprobePath(ffprobeInstaller.path);

@Injectable()
export class MediaService {
  private readonly logger = new Logger(MediaService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly s3Service: S3Service,
    private readonly referralService: ReferralService,
    @InjectQueue('transcoding-queue') private transcodingQueue: Queue,
  ) {}

  // --- MEDIA MANAGEMENT ---

  async findAll(type?: 'MOVIE' | 'SERIES') {
    const media = await this.prisma.media.findMany({
      where: { 
        ...this.getPublicCriteria(),
        ...(type && { type })
      },
      include: { 
        episodes: true,
        audioTracks: true,
        subtitleTracks: true
      },
      orderBy: { createdAt: 'desc' }
    });

    // Map fields for frontend compatibility
    const mapped = media.map(m => ({
      ...m,
      thumbnail: m.posterUrl || m.backdropUrl,
    }));

    return Promise.all(mapped.map(m => this.signMediaUrls(m)));
  }

  async findOne(id: string) {
    // 1. Try finding as Media (Movie/Series)
    let media = await this.prisma.media.findUnique({
      where: { id },
      include: { 
        episodes: { 
          orderBy: { episodeNumber: 'asc' },
          include: { audioTracks: true, subtitleTracks: true }
        },
        audioTracks: true,
        subtitleTracks: true
      }
    });

    if (media) {
      const totalDuration = media.type === 'SERIES' 
        ? media.episodes.reduce((acc, ep) => acc + (ep.duration || 0), 0)
        : media.duration;

      const result = {
        ...media,
        totalDuration,
        thumbnail: media.posterUrl || media.backdropUrl,
      };

      return this.signMediaUrls(result);
    }

    // 2. Try finding as Episode
    const episode = await this.prisma.episode.findUnique({
      where: { id },
      include: { 
        media: { 
          include: { 
            episodes: { orderBy: { episodeNumber: 'asc' } },
            audioTracks: true,
            subtitleTracks: true
          } 
        },
        audioTracks: true,
        subtitleTracks: true
      }
    });

    if (episode) {
      const result = {
        ...episode.media,
        id: episode.id, // Return episode ID as main ID for the player
        mediaId: episode.media.id,
        title: episode.media.title, // Series Title
        episodeTitle: episode.title,
        description: episode.description || episode.media.description,
        url: episode.url || episode.media.url,
        duration: episode.duration,
        thumbnail: episode.media.posterUrl || episode.media.backdropUrl,
        isEpisode: true,
        episodeNumber: episode.episodeNumber,
        seasonNumber: episode.seasonNumber,
        audioTracks: episode.audioTracks?.length ? episode.audioTracks : episode.media.audioTracks,
        subtitleTracks: episode.subtitleTracks?.length ? episode.subtitleTracks : episode.media.subtitleTracks,
      };

      return this.signMediaUrls(result);
    }

    throw new NotFoundException('Content not found');
  }

  async create(data: any) {
    const { standardizeLanguage } = require('../utils/language.utils');
    const { episodes, audioTracks, subtitleTracks, ...mediaData } = data;
    
    // Standardize top-level languages if provided
    if (mediaData.languages && Array.isArray(mediaData.languages)) {
      mediaData.languages = mediaData.languages.map(l => standardizeLanguage(l));
    }

    const mappedEpisodes = episodes ? episodes.map((ep: any) => {
      const {
        title,
        description,
        seasonNumber,
        episodeNumber,
        url,
        masterUrl,
        duration,
        thumbnail,
        thumbnailUrl,
        size,
        codec,
        width,
        height,
        bitrate,
        processingStatus,
        processingProgress,
        processingLog,
        subtitles,
        sidecarSubtitles,
        audioTracks: epAudio,
        sidecarAudio,
        subtitleTracks: epSubs,
      } = ep;
      
      const subs = epSubs || sidecarSubtitles || subtitles || [];
      const audios = epAudio || sidecarAudio || [];

      return {
        title,
        description: description || '',
        seasonNumber: seasonNumber ? Number(seasonNumber) : 1,
        episodeNumber: episodeNumber ? Number(episodeNumber) : 1,
        url,
        masterUrl,
        duration: duration ? Number(duration) : 0,
        thumbnail,
        thumbnailUrl,
        codec,
        width,
        height,
        bitrate,
        processingStatus,
        processingProgress,
        processingLog,
        audioTracks: audios.length ? {
          create: audios.map((t: any) => ({
            name: t.name,
            url: t.url,
            language: standardizeLanguage(t.language || t.lang || t.name),
            isDefault: t.isDefault || false
          }))
        } : undefined,
        subtitleTracks: subs.length ? {
          create: subs.map((t: any) => ({
            name: t.name,
            url: t.url,
            language: standardizeLanguage(t.language || t.lang || t.name)
          }))
        } : undefined
      };
    }) : undefined;

    const created = await this.prisma.media.create({
      data: {
        ...mediaData,
        episodes: mappedEpisodes ? { create: mappedEpisodes } : undefined,
        audioTracks: audioTracks ? { 
          create: audioTracks.map((t: any) => ({
            name: t.name,
            url: t.url,
            language: standardizeLanguage(t.language || t.lang || t.name),
            isDefault: t.isDefault || false
          })) 
        } : undefined,
        subtitleTracks: subtitleTracks ? { 
          create: subtitleTracks.map((t: any) => ({
            name: t.name,
            url: t.url,
            language: standardizeLanguage(t.language || t.lang || t.name)
          })) 
        } : undefined
      },
      include: { 
        episodes: true,
        audioTracks: true,
        subtitleTracks: true
      }
    });

    return created;
  }

  async update(id: string, data: any) {
    const { standardizeLanguage } = require('../utils/language.utils');
    const { episodes, audioTracks, subtitleTracks, ...mediaData } = data;

    // Prevent accidental masterUrl pollution with .m3u8 playlist URLs
    if (mediaData.masterUrl && mediaData.masterUrl.includes('.m3u8')) {
      if (!mediaData.url) mediaData.url = mediaData.masterUrl;
      delete mediaData.masterUrl;
    }
    
    // Standardize top-level languages if provided
    if (mediaData.languages && Array.isArray(mediaData.languages)) {
      mediaData.languages = mediaData.languages.map(l => standardizeLanguage(l));
    }

    // Get existing media to handle asset cleanup
    const existing = await this.prisma.media.findUnique({ where: { id } });
    if (existing) {
      // 1. Cleanup old Poster if changed
      if (mediaData.posterUrl && existing.posterUrl && mediaData.posterUrl !== existing.posterUrl) {
        this.s3Service.deleteFile(this.extractS3Key(existing.posterUrl))
          .catch(err => this.logger.warn(`Failed to cleanup old poster: ${err.message}`));
      }

      // 2. Cleanup old Backdrop if changed
      if (mediaData.backdropUrl && existing.backdropUrl && mediaData.backdropUrl !== existing.backdropUrl) {
        this.s3Service.deleteFile(this.extractS3Key(existing.backdropUrl))
          .catch(err => this.logger.warn(`Failed to cleanup old backdrop: ${err.message}`));
      }

      // 3. Cleanup old Master URL if changed
      if (mediaData.masterUrl && existing.masterUrl && mediaData.masterUrl !== existing.masterUrl) {
        this.s3Service.deleteFile(this.extractS3Key(existing.masterUrl))
          .catch(err => this.logger.warn(`Failed to cleanup old master: ${err.message}`));
      }
    }

    // 1. Update Media fields
    const updatedMedia = await this.prisma.media.update({
      where: { id },
      data: {
        ...mediaData,
        audioTracks: audioTracks ? { 
          deleteMany: {}, 
          create: audioTracks.map((t: any) => ({
            name: t.name,
            url: t.url,
            language: standardizeLanguage(t.language || t.lang || t.name),
            isDefault: t.isDefault || false
          })) 
        } : undefined,
        subtitleTracks: subtitleTracks ? { 
          deleteMany: {}, 
          create: subtitleTracks.map((t: any) => ({
            name: t.name,
            url: t.url,
            language: standardizeLanguage(t.language || t.lang || t.name)
          })) 
        } : undefined
      },
      include: { 
        episodes: true,
        audioTracks: true,
        subtitleTracks: true
      }
    });

    // 2. Handle episodes if provided
    if (episodes && episodes.length > 0) {
      for (const ep of episodes) {
        const subs = ep.subtitleTracks || ep.sidecarSubtitles || ep.subtitles || [];
        const audios = ep.audioTracks || ep.sidecarAudio || [];

        const epData = {
          title: ep.title,
          description: ep.description || '',
          seasonNumber: ep.seasonNumber ? parseInt(ep.seasonNumber) : 1,
          episodeNumber: ep.episodeNumber ? parseInt(ep.episodeNumber) : 1,
          masterUrl: ep.masterUrl,
          url: ep.url,
          thumbnail: ep.thumbnail,
          duration: ep.duration ? parseInt(ep.duration) : undefined,
        };

        if (ep.id && ep.id !== 'undefined') {
          await this.prisma.episode.update({
            where: { id: ep.id },
            data: {
              ...epData,
              audioTracks: audios.length ? {
                deleteMany: {},
                create: audios.map((t: any) => ({
                  name: t.name,
                  url: t.url,
                  language: standardizeLanguage(t.language || t.lang || t.name),
                  isDefault: t.isDefault || false
                }))
              } : undefined,
              subtitleTracks: subs.length ? {
                deleteMany: {},
                create: subs.map((t: any) => ({
                  name: t.name,
                  url: t.url,
                  language: standardizeLanguage(t.language || t.lang || t.name)
                }))
              } : undefined
            }
          });
        } else {
          await this.prisma.episode.create({
            data: {
              ...epData,
              mediaId: id,
              audioTracks: audios.length ? {
                create: audios.map((t: any) => ({
                  name: t.name,
                  url: t.url,
                  language: standardizeLanguage(t.language || t.lang || t.name),
                  isDefault: t.isDefault || false
                }))
              } : undefined,
              subtitleTracks: subs.length ? {
                create: subs.map((t: any) => ({
                  name: t.name,
                  url: t.url,
                  language: standardizeLanguage(t.language || t.lang || t.name)
                }))
              } : undefined
            }
          });
        }
      }
    }

    return this.prisma.media.findUnique({
      where: { id },
      include: { 
        episodes: true,
        audioTracks: true,
        subtitleTracks: true
      }
    });
  }

  async delete(id: string) {
    const media = await this.prisma.media.findUnique({ where: { id } });
    if (!media) return;

    await this.prisma.watchSession.deleteMany({ where: { mediaId: id } });
    
    try {
      if ((this.prisma as any).history) {
        await (this.prisma as any).history.deleteMany({ where: { mediaId: id } });
      }
    } catch (e) {}

    if (media.posterUrl) await this.s3Service.deleteFile(this.extractS3Key(media.posterUrl));
    if (media.backdropUrl) await this.s3Service.deleteFile(this.extractS3Key(media.backdropUrl));
    if (media.masterUrl) await this.s3Service.deleteFile(this.extractS3Key(media.masterUrl));
    
    await this.s3Service.deleteFolder(`media/${id}/`);

    return this.prisma.media.delete({ where: { id } });
  }

  private extractS3Key(url: string): string {
    try {
      const parts = url.split('.amazonaws.com/');
      return parts.length > 1 ? parts[1] : url;
    } catch (e) {
      return url;
    }
  }

  // --- EPISODE MANAGEMENT ---

  async addEpisode(mediaId: string, data: any) {
    return this.prisma.episode.create({
      data: { ...data, mediaId }
    });
  }

  async deleteEpisode(id: string) {
    return this.prisma.episode.delete({ where: { id } });
  }

  // --- UNIFIED WATCH LOGIC ---

  async startSession(userId: string, targetId: string, providedEpisodeId?: string, ip?: string) {
    const internalUserId = await this.resolveUserId(userId);
    if (!internalUserId) return { success: true, guest: true };
    const { mediaId, episodeId } = await this.resolveTarget(targetId, providedEpisodeId);
    
    let country: string | null = null;
    let state: string | null = null;
    if (ip && ip !== '::1' && ip !== '127.0.0.1') {
      const geo = geoip.lookup(ip);
      if (geo) {
        country = geo.country;
        state = geo.region;
      }
    }

    const session = await this.prisma.watchSession.findFirst({
      where: { 
        userId: internalUserId, 
        mediaId, 
        episodeId: episodeId || null 
      }
    });

    if (session) {
      return this.prisma.watchSession.update({
        where: { id: session.id },
        data: { 
          lastSeenAt: new Date(),
          ...(country && !session.country ? { country } : {}),
          ...(state && !session.state ? { state } : {})
        }
      });
    }

    this.logger.log(`🎬 [SESSION_START] User: ${userId}, Target: ${targetId}`);
    this.logger.log(`🎬 [SESSION_START] InternalUser: ${internalUserId}, Target: ${targetId}`);
    return this.prisma.watchSession.create({
      data: { 
        userId: internalUserId, 
        mediaId, 
        episodeId: episodeId || null,
        country,
        state
      }
    });
  }

  async updateProgress(userId: string, targetId: string, currentPosition: number, providedEpisodeId?: string) {
    const internalUserId = await this.resolveUserId(userId);
    if (!internalUserId) return { success: true, guest: true };
    const { mediaId, episodeId } = await this.resolveTarget(targetId, providedEpisodeId);
    
    const session = await this.prisma.watchSession.findFirst({
      where: { 
        userId: internalUserId, 
        mediaId, 
        episodeId: episodeId || null 
      }
    });

    if (!session) throw new NotFoundException('Watch session not found');

    let duration = await this.getContentDuration(mediaId, episodeId);

    const newProgress = duration > 0 ? Math.min(0.99, currentPosition / duration) : 0;

    // Calculate additional watch time (only if moving forward and not a huge jump)
    let additionalTime = 0;
    if (currentPosition > session.lastPosition) {
      const diff = currentPosition - session.lastPosition;
      // Increased threshold to 5 mins (300s) to handle network delays or backgrounding
      // while still preventing skips/jumps from inflating stats.
      if (diff < 300) {
        additionalTime = diff;
      }
    }

    const wasAlreadyCompleted = session.isCompleted;
    const nowCompleted = newProgress > 0.9;

    const [updatedSession] = await this.prisma.$transaction([
      this.prisma.watchSession.update({
        where: { id: session.id },
        data: {
          lastPosition: currentPosition,
          progress: newProgress,
          totalWatchTime: { increment: Math.max(0, additionalTime) },
          lastSeenAt: new Date(),
          isCompleted: nowCompleted,
        }
      }),
      this.prisma.user.update({
        where: { id: internalUserId },
        data: {
          totalWatchTime: { increment: Math.max(0, additionalTime) }
        }
      })
    ]);

    // P1.1 — Fire FIRST_WATCH referral event on first completion
    // Only trigger once: when isCompleted flips from false → true for the first time
    if (!wasAlreadyCompleted && nowCompleted) {
      // Check if this is the user's FIRST ever completion (across all content)
      const priorCompletions = await this.prisma.watchSession.count({
        where: {
          userId: internalUserId,
          isCompleted: true,
          id: { not: session.id }, // exclude the one we just updated
        }
      });

      if (priorCompletions === 0) {
        this.logger.log(`🎯 [REFERRAL_TRIGGER] First completion for user ${internalUserId}. Firing FIRST_WATCH event.`);
        // Fire async — don't block the progress update response
        this.referralService.trackEvent(internalUserId, 'FIRST_WATCH', session.id)
          .catch(err => this.logger.error(`❌ [REFERRAL_TRIGGER_ERROR] FIRST_WATCH failed for ${internalUserId}`, err));
      }
    }

    return updatedSession;
  }

  async recordSkip(userId: string, targetId: string, providedEpisodeId?: string) {
    const internalUserId = await this.resolveUserId(userId);
    if (!internalUserId) return;
    const { mediaId, episodeId } = await this.resolveTarget(targetId, providedEpisodeId);
    
    return this.prisma.watchSession.updateMany({
      where: { 
        userId: internalUserId, 
        mediaId, 
        episodeId: episodeId ? episodeId : null
      } as any,
      data: {
        skipCount: { increment: 1 }
      }
    });
  }

  /**
   * P1.4 — Lightweight heartbeat: only update lastSeenAt.
   * Cheaper than updateProgress for frequent 30s pings from the player.
   */
  async heartbeat(userId: string, targetId: string, providedEpisodeId?: string) {
    const internalUserId = await this.resolveUserId(userId);
    if (!internalUserId) return { success: true, guest: true };
    const { mediaId, episodeId } = await this.resolveTarget(targetId, providedEpisodeId);

    const result = await this.prisma.watchSession.updateMany({
      where: {
        userId: internalUserId,
        mediaId,
        episodeId: episodeId || null,
        isCompleted: false, // Only heartbeat active (incomplete) sessions
      } as any,
      data: { lastSeenAt: new Date() },
    });

    return { updated: result.count };
  }






  async getRecommendations(mediaId: string) {
    // 1. Find users who watched this media
    const usersWhoWatched = await this.prisma.watchSession.findMany({
      where: { mediaId },
      select: { userId: true },
      distinct: ['userId']
    });

    const userIds = usersWhoWatched.map(u => u.userId);

    if (userIds.length === 0) {
      // Fallback to trending or related by genre if no one has watched it yet
      const media = await this.prisma.media.findUnique({ where: { id: mediaId } });
      return this.prisma.media.findMany({
        where: { 
          id: { not: mediaId },
          isActive: true,
          genre: { hasSome: media?.genre || [] }
        },
        take: 10,
        orderBy: { rating: 'desc' }
      });
    }

    // 2. Find what else those users watched
    const recommendations = await this.prisma.watchSession.groupBy({
      by: ['mediaId'],
      where: { 
        userId: { in: userIds },
        mediaId: { not: mediaId }
      },
      _count: {
        userId: true
      },
      orderBy: {
        _count: {
          userId: 'desc'
        }
      },
      take: 10
    });

    const recommendedMediaIds = recommendations.map(r => r.mediaId);

    // 3. Fetch the actual media records
    const recommendedMedia = await this.prisma.media.findMany({
      where: { 
        id: { in: recommendedMediaIds },
        ...this.getPublicCriteria()
      },
      include: { 
        episodes: true,
        audioTracks: true,
        subtitleTracks: true
      }
    });

    // Map fields for frontend compatibility
    const mapped = recommendedMedia.map(m => ({
      ...m,
      thumbnail: m.posterUrl || m.backdropUrl,
    }));

    return Promise.all(mapped.map(m => this.signMediaUrls(m)));
  }

  async getContinueWatching(userId: string) {
    const internalUserId = await this.resolveUserId(userId);
    if (!internalUserId) return [];
    const sessions = await this.prisma.watchSession.findMany({
      where: { 
        userId: internalUserId,
        isCompleted: false,
        progress: { gt: 0.05 } // Only show if they've watched more than 5%
      },
      include: { 
        media: {
          include: { 
            episodes: true,
            audioTracks: true,
            subtitleTracks: true
          }
        },
        episode: {
          include: {
            audioTracks: true,
            subtitleTracks: true
          }
        } 
      },
      orderBy: { lastSeenAt: 'desc' },
      take: 10
    });

    const mapped = (sessions as any[]).map(s => {
      const content = s.episode || s.media;
      return {
        ...s,
        content: {
          ...content,
          id: s.episodeId || s.mediaId, // Use the specific ID for the player
          mediaId: s.mediaId,
          title: s.media.title,
          episodeTitle: s.episode?.title,
          thumbnail: s.episode?.thumbnail || s.media.posterUrl || s.media.backdropUrl,
          isEpisode: !!s.episodeId,
          progress: s.progress,
          lastPosition: s.lastPosition
        }
      };
    });

    return Promise.all(mapped.map(m => this.signMediaUrls(m)));
  }

  async getWatchHistory(userId: string) {
    const internalUserId = await this.resolveUserId(userId);
    if (!internalUserId) return [];
    const sessions = await this.prisma.watchSession.findMany({
      where: { userId: internalUserId },
      include: { 
        media: {
          include: { 
            episodes: true,
            audioTracks: true,
            subtitleTracks: true
          }
        },
        episode: {
          include: {
            audioTracks: true,
            subtitleTracks: true
          }
        } 
      },
      orderBy: { lastSeenAt: 'desc' },
      take: 50
    });

    this.logger.log(`📚 [HISTORY_FETCH] InternalUser: ${internalUserId}, Sessions Found: ${sessions.length}`);
    const mapped = (sessions as any[]).map(s => {
      const content = s.episode || s.media;
      return {
        ...s,
        content: {
          ...content,
          id: s.episodeId || s.mediaId,
          mediaId: s.mediaId,
          title: s.media.title,
          episodeTitle: s.episode?.title,
          thumbnail: s.episode?.thumbnail || s.media.posterUrl || s.media.backdropUrl,
          isEpisode: !!s.episodeId,
          progress: s.progress,
          lastPosition: s.lastPosition
        }
      };
    });

    return Promise.all(mapped.map(m => this.signMediaUrls(m)));
  }

  async clearHistory(userId: string) {
    const internalUserId = await this.resolveUserId(userId);
    if (!internalUserId) return { success: false };
    return this.prisma.watchSession.deleteMany({
      where: { userId: internalUserId }
    });
  }

  async removeHistoryItem(userId: string, mediaId: string, episodeId?: string) {
    const internalUserId = await this.resolveUserId(userId);
    if (!internalUserId) return { success: false };
    return this.prisma.watchSession.deleteMany({
      where: { 
        userId: internalUserId,
        mediaId,
        episodeId: episodeId || null
      }
    });
  }
  async getWatchStats(userId: string) {
    const internalUserId = await this.resolveUserId(userId);
    if (!internalUserId) return { totalWatchTime: 0, favoriteGenre: 'None', completedCount: 0 };

    const [sessions, user] = await Promise.all([
      this.prisma.watchSession.findMany({
        where: { userId: internalUserId },
        include: { media: { select: { genre: true } } }
      }),
      this.prisma.user.findUnique({
        where: { id: internalUserId },
        select: { createdAt: true }
      })
    ]);

    const totalSeconds = sessions.reduce((acc, s) => acc + (s.totalWatchTime || 0), 0);
    const completedCount = sessions.filter(s => s.isCompleted).length;

    // Calculate favorite genre
    const genres: Record<string, number> = {};
    sessions.forEach(s => {
      s.media.genre.forEach(g => {
        genres[g] = (genres[g] || 0) + (s.totalWatchTime || 0);
      });
    });

    const favoriteGenre = Object.entries(genres).sort((a, b) => b[1] - a[1])[0]?.[0] || 'Discovery';

    return {
      totalWatchTime: totalSeconds,
      totalWatchTimeHours: Math.round(totalSeconds / 3600 * 10) / 10,
      completedCount,
      favoriteGenre,
      memberSince: user?.createdAt
    };
  }

  async getGlobalAnalytics() {
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const last24h = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const liveThreshold = new Date(Date.now() - 3 * 60 * 1000); // last 3 mins

    const [
      topVideos,
      totalSessions,
      totalWatchTime,
      activeUsersResult,
      dailyWatchTime,
      genreStats,
      allMedia,
      allMediaSessions,
      allCompletions,
      concurrentViewersResult,
      geoDistribution,
      topSearchesData,
      zeroResultSearchesData,
      recentMissesData
    ] = await Promise.all([
      // Top 10 videos by total views + completion stats
      this.prisma.watchSession.groupBy({
        by: ['mediaId'],
        _sum: { totalWatchTime: true },
        _count: { id: true, userId: true },
        orderBy: { _count: { id: 'desc' } },
        take: 10
      }),
      // Total sessions
      this.prisma.watchSession.count(),
      // Total watch time
      this.prisma.watchSession.aggregate({
        _sum: { totalWatchTime: true }
      }),
      // Active users (last 24h)
      this.prisma.watchSession.groupBy({
        by: ['userId'],
        where: { lastSeenAt: { gte: last24h } },
      }),
      // Daily Watch Time Trend (last 7 days)
      this.prisma.watchSession.findMany({
        where: { lastSeenAt: { gte: sevenDaysAgo } },
        select: { totalWatchTime: true, lastSeenAt: true }
      }),
      // Genre-based watch time
      this.prisma.media.findMany({
        select: { id: true, genre: true }
      }),
      // All media list
      this.prisma.media.findMany({
        select: { id: true, title: true, type: true, posterUrl: true, genre: true }
      }),
      // All watch sessions stats
      this.prisma.watchSession.groupBy({
        by: ['mediaId'],
        _sum: { totalWatchTime: true },
        _count: { userId: true, id: true }
      }),
      // All completions
      this.prisma.watchSession.groupBy({
        by: ['mediaId'],
        where: { isCompleted: true },
        _count: { id: true }
      }),
      // Concurrent viewers
      this.prisma.watchSession.groupBy({
        by: ['userId'],
        where: { lastSeenAt: { gte: liveThreshold } }
      }),
      // Geographic Distribution
      this.prisma.watchSession.groupBy({
        by: ['country', 'state'],
        _count: { id: true },
        where: { country: { not: null } }
      }),
      // Top Searches (results > 0)
      this.prisma.searchQuery.groupBy({
        by: ['query'],
        _count: { id: true },
        where: { resultsCount: { gt: 0 } },
        orderBy: { _count: { id: 'desc' } },
        take: 10
      }),
      // Zero-result Searches
      this.prisma.searchQuery.groupBy({
        by: ['query'],
        _count: { id: true },
        where: { resultsCount: 0 },
        orderBy: { _count: { id: 'desc' } },
        take: 10
      }),
      // Recent Zero-result Searches (Live Terminal)
      this.prisma.searchQuery.findMany({
        where: { resultsCount: 0 },
        select: { query: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: 30
      })
    ]);

    // Calculate Completion Rates for top videos
    const completionStats = await this.prisma.watchSession.groupBy({
      by: ['mediaId'],
      where: { isCompleted: true },
      _count: { userId: true }
    });

    // Fetch media details for top videos
    const topVideoDetails = await this.prisma.media.findMany({
      where: { id: { in: topVideos.map(v => v.mediaId) } },
      select: { id: true, title: true, type: true, posterUrl: true }
    });

    const topVideosMapped = topVideos.map(v => {
      const detail = topVideoDetails.find(d => d.id === v.mediaId);
      const completions = completionStats.find(c => c.mediaId === v.mediaId)?._count.userId || 0;
      return {
        ...v,
        title: detail?.title || 'Unknown',
        type: detail?.type,
        posterUrl: detail?.posterUrl,
        totalViews: v._count.id,
        watchTimeMinutes: Math.round((v._sum.totalWatchTime || 0) / 60),
        completionRate: v._count.userId > 0 ? Math.round((completions / v._count.userId) * 100) : 0
      };
    });

    // Map all media to stats
    const allMediaStats = allMedia.map(m => {
      const stats = allMediaSessions.find(s => s.mediaId === m.id);
      const completions = allCompletions.find(c => c.mediaId === m.id)?._count.id || 0;

      const totalWatchTimeSeconds = stats?._sum.totalWatchTime || 0;
      const totalViews = stats?._count.id || 0;
      const uniqueViews = stats?._count.userId || 0;

      return {
        id: m.id,
        title: m.title,
        type: m.type,
        posterUrl: m.posterUrl,
        genre: m.genre,
        totalViews,
        uniqueViews,
        watchTimeMinutes: Math.round(totalWatchTimeSeconds / 60),
        completionRate: totalViews > 0 ? Math.round((completions / totalViews) * 100) : 0
      };
    }).sort((a, b) => b.totalViews - a.totalViews);

    // Process Daily Trend
    const trendMap = new Map();
    for (let i = 0; i < 7; i++) {
      const date = new Date();
      date.setDate(date.getDate() - i);
      const dateStr = date.toISOString().split('T')[0];
      trendMap.set(dateStr, 0);
    }

    dailyWatchTime.forEach(s => {
      const dateStr = s.lastSeenAt.toISOString().split('T')[0];
      if (trendMap.has(dateStr)) {
        trendMap.set(dateStr, trendMap.get(dateStr) + (s.totalWatchTime || 0));
      }
    });

    const dailyTrend = Array.from(trendMap.entries())
      .map(([date, seconds]) => ({ date, minutes: Math.round(seconds / 60) }))
      .reverse();

    // Watch progress distribution (Drop-off points Heatmap)
    const distribution = await this.prisma.watchSession.findMany({
      select: { progress: true }
    });

    const dropOffHeatmap = {
      '0-10%': distribution.filter(s => s.progress <= 0.1).length,
      '10-20%': distribution.filter(s => s.progress > 0.1 && s.progress <= 0.2).length,
      '20-30%': distribution.filter(s => s.progress > 0.2 && s.progress <= 0.3).length,
      '30-40%': distribution.filter(s => s.progress > 0.3 && s.progress <= 0.4).length,
      '40-50%': distribution.filter(s => s.progress > 0.4 && s.progress <= 0.5).length,
      '50-60%': distribution.filter(s => s.progress > 0.5 && s.progress <= 0.6).length,
      '60-70%': distribution.filter(s => s.progress > 0.6 && s.progress <= 0.7).length,
      '70-80%': distribution.filter(s => s.progress > 0.7 && s.progress <= 0.8).length,
      '80-90%': distribution.filter(s => s.progress > 0.8 && s.progress <= 0.9).length,
      '90-100%': distribution.filter(s => s.progress > 0.9).length,
    };

    // Calculate Retention Rate (Week-over-Week)
    const fourteenDaysAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
    const [previousWeekUsers, currentWeekUsers] = await Promise.all([
      this.prisma.watchSession.groupBy({
        by: ['userId'],
        where: { lastSeenAt: { gte: fourteenDaysAgo, lt: sevenDaysAgo } }
      }),
      this.prisma.watchSession.groupBy({
        by: ['userId'],
        where: { lastSeenAt: { gte: sevenDaysAgo } }
      })
    ]);

    const prevIds = new Set(previousWeekUsers.map(u => u.userId));
    const retained = currentWeekUsers.filter(u => prevIds.has(u.userId)).length;
    const retentionRate = previousWeekUsers.length > 0 
      ? Math.round((retained / previousWeekUsers.length) * 100) 
      : 0;

    // Audience Growth (New users per day)
    const newUserTrend = await this.prisma.user.findMany({
      where: { createdAt: { gte: sevenDaysAgo } },
      select: { createdAt: true }
    });

    const growthMap = new Map();
    for (let i = 0; i < 7; i++) {
      const date = new Date();
      date.setDate(date.getDate() - i);
      growthMap.set(date.toISOString().split('T')[0], 0);
    }
    newUserTrend.forEach(u => {
      const dateStr = u.createdAt.toISOString().split('T')[0];
      if (growthMap.has(dateStr)) growthMap.set(dateStr, growthMap.get(dateStr) + 1);
    });
    const audienceGrowth = Array.from(growthMap.entries())
      .map(([date, count]) => ({ date, count }))
      .reverse();

    // Storage Usage & User Count
    const [userCount, mediaStorage, episodeStorage, queueStatsRaw] = await Promise.all([
      this.prisma.user.count(),
      this.prisma.media.aggregate({ _sum: { size: true } }),
      this.prisma.episode.aggregate({ _sum: { size: true } }),
      (this.prisma as any).transcodingJob.groupBy({
        by: ['status'],
        _count: { id: true }
      })
    ]);

    const totalStorageBytes = Number(mediaStorage._sum.size || 0n) + Number(episodeStorage._sum.size || 0n);
    const storageUsageGB = Math.round((totalStorageBytes / (1024 * 1024 * 1024)) * 100) / 100;

    const queueStats = {
      pending: queueStatsRaw.find((q: any) => q.status === 'PENDING')?._count.id || 0,
      processing: queueStatsRaw.find((q: any) => q.status === 'PROCESSING')?._count.id || 0,
      failed: queueStatsRaw.find((q: any) => q.status === 'FAILED')?._count.id || 0,
      completed: queueStatsRaw.find((q: any) => q.status === 'READY')?._count.id || 0,
    };

    return {
      overview: {
        totalUsers: userCount,
        totalWatchTimeMinutes: Math.round((totalWatchTime._sum.totalWatchTime || 0) / 60),
        totalSessions,
        activeUsers24h: activeUsersResult.length,
        concurrentViewers: concurrentViewersResult.length,
        avgWatchTimeMinutes: totalSessions > 0 ? Math.round((totalWatchTime._sum.totalWatchTime || 0) / totalSessions / 60) : 0,
        retentionRate,
        storageUsageGB,
      },
      queueStats,
      topVideos: topVideosMapped,
      allMediaStats,
      dailyTrend,
      audienceGrowth,
      dropOffHeatmap,
      genreStats: allMedia.reduce((acc: any, m: any) => {
        const stats = allMediaSessions.find(s => s.mediaId === m.id);
        const views = stats?._count.id || 0;
        m.genre.forEach((g: string) => {
          acc[g] = (acc[g] || 0) + views;
        });
        return acc;
      }, {}),
      geoStats: geoDistribution.map(g => ({
        country: g.country,
        state: g.state,
        views: g._count.id
      })),
      searchIntelligence: {
        topSearches: topSearchesData.map(s => ({ query: s.query, count: s._count.id })),
        zeroResultSearches: zeroResultSearchesData.map(s => ({ query: s.query, count: s._count.id })),
        liveMisses: recentMissesData.map(s => ({ query: s.query, timestamp: s.createdAt.toISOString() }))
      }
    };
  }

  async search(query: string) {
    if (!query) return this.findAll();

    const results = await this.prisma.media.findMany({
      where: {
        ...this.getPublicCriteria(),
        OR: [
          { title: { contains: query, mode: 'insensitive' } },
          { cast: { hasSome: [query] } },
          { genre: { hasSome: [query] } },
          { tags: { contains: query, mode: 'insensitive' } },
          { description: { contains: query, mode: 'insensitive' } },
        ]
      },
      include: { 
        episodes: true,
        audioTracks: true,
        subtitleTracks: true
      }
    });

    return Promise.all(results.map(m => this.signMediaUrls(m)));
  }

  async getTrending() {
    const topVideos = await this.prisma.watchSession.groupBy({
      by: ['mediaId'],
      _sum: { totalWatchTime: true },
      orderBy: { _sum: { totalWatchTime: 'desc' } },
      take: 10
    });

    const media = await this.prisma.media.findMany({
      where: { 
        id: { in: topVideos.map(v => v.mediaId) },
        ...this.getPublicCriteria()
      },
      include: { 
        episodes: true,
        audioTracks: true,
        subtitleTracks: true
      }
    });

    const sorted = media.sort((a, b) => {
      const aTime = topVideos.find(v => v.mediaId === a.id)?._sum.totalWatchTime || 0;
      const bTime = topVideos.find(v => v.mediaId === b.id)?._sum.totalWatchTime || 0;
      return bTime - aTime;
    });

    return Promise.all(sorted.map(m => this.signMediaUrls(m)));
  }

  async getNewReleases() {
    const results = await this.prisma.media.findMany({
      where: this.getPublicCriteria(),
      orderBy: { createdAt: 'desc' },
      take: 10,
      include: { 
        episodes: true,
        audioTracks: true,
        subtitleTracks: true
      }
    });

    return Promise.all(results.map(m => this.signMediaUrls(m)));
  }

  async logSearchQuery(query: string, resultsCount: number, userId?: string) {
    // Only log if it's meaningful (e.g. at least 2 chars)
    if (query.length < 2) return;
    try {
      await this.prisma.searchQuery.create({
        data: {
          query: query.toLowerCase(),
          resultsCount,
          ...(userId && { userId })
        }
      });
    } catch (e) {
      this.logger.error('Failed to log search query', e);
    }
  }

  async getBecauseYouWatched(userId: string) {
    const internalUserId = await this.resolveUserId(userId);
    if (!internalUserId) return { baseTitle: '', items: [] };

    // Get last watched media
    const lastSession = await this.prisma.watchSession.findFirst({
      where: { userId: internalUserId },
      orderBy: { lastSeenAt: 'desc' },
      select: { mediaId: true }
    });

    if (!lastSession) return { baseTitle: '', items: [] };

    const lastMedia = await this.prisma.media.findUnique({
      where: { id: lastSession.mediaId },
      select: { genre: true, title: true }
    });

    if (!lastMedia || !lastMedia.genre?.length) return { baseTitle: '', items: [] };

    // Find other media with overlapping genres
    const recommendations = await this.prisma.media.findMany({
      where: {
        id: { not: lastSession.mediaId },
        genre: { hasSome: lastMedia.genre },
        ...this.getPublicCriteria()
      },
      take: 10,
      include: { 
        episodes: true,
        audioTracks: true,
        subtitleTracks: true
      }
    });

    const signedItems = await Promise.all(recommendations.map(m => this.signMediaUrls(m)));

    return {
      baseTitle: lastMedia.title,
      items: signedItems
    };
  }

  async getHomeFeed(userId: string) {
    const config = await this.prisma.homeConfig.findUnique({
      where: { id: 'singleton' }
    });

    // 3. Movies
    const finalMovies = config?.topMovieMediaIds?.length ? await this.prisma.media.findMany({
      where: { id: { in: config.topMovieMediaIds }, ...this.getPublicCriteria() },
      include: { 
        episodes: true,
        audioTracks: true,
        subtitleTracks: true
      }
    }) : await this.prisma.media.findMany({
      where: { type: 'MOVIE', ...this.getPublicCriteria() },
      orderBy: { rating: 'desc' },
      take: 10,
      include: { episodes: true }
    });

    // 4. Series
    const finalSeries = config?.topSeriesMediaIds?.length ? await this.prisma.media.findMany({
      where: { id: { in: config.topSeriesMediaIds }, ...this.getPublicCriteria() },
      include: { 
        episodes: true,
        audioTracks: true,
        subtitleTracks: true
      }
    }) : await this.prisma.media.findMany({
      where: { type: 'SERIES', ...this.getPublicCriteria() },
      orderBy: { rating: 'desc' },
      take: 10,
      include: { episodes: true }
    });

    const [
      featured,
      trending,
      newReleases,
    ] = await Promise.all([
      // Featured (RESTORED)
      config?.featuredMediaId ? this.prisma.media.findMany({
        where: { id: config.featuredMediaId, ...this.getPublicCriteria() },
        include: { 
          episodes: true,
          audioTracks: true,
          subtitleTracks: true
        }
      }) : this.prisma.media.findMany({
        where: { isFeatured: true, ...this.getPublicCriteria() },
        take: 5,
        include: { 
          episodes: true,
          audioTracks: true,
          subtitleTracks: true
        }
      }),

      // 1. Trending (Explicitly Assigned Only)
      config?.trendingMediaIds?.length ? this.prisma.media.findMany({
        where: { id: { in: config.trendingMediaIds }, ...this.getPublicCriteria() },
        include: { 
          episodes: true,
          audioTracks: true,
          subtitleTracks: true
        }
      }) : Promise.resolve([]),

      // 2. Latest (New Releases)
      config?.newReleaseMediaIds?.length ? this.prisma.media.findMany({
        where: { id: { in: config.newReleaseMediaIds }, ...this.getPublicCriteria() },
        include: { 
          episodes: true,
          audioTracks: true,
          subtitleTracks: true
        }
      }) : this.getNewReleases(),
    ]);

    // Apply signing
    const [signedFeatured, signedTrending, signedNew, signedMovies, signedSeries] = await Promise.all([
      Promise.all(featured.map(m => this.signMediaUrls(m))),
      Promise.all((trending as any[] || []).sort((a, b) => config!.trendingMediaIds!.indexOf(a.id) - config!.trendingMediaIds!.indexOf(b.id)).map(m => this.signMediaUrls(m))),
      Promise.all(newReleases.map(m => this.signMediaUrls(m))),
      Promise.all(finalMovies.map(m => this.signMediaUrls(m))),
      Promise.all(finalSeries.map(m => this.signMediaUrls(m)))
    ]);

    const sections = [
      { title: 'Trending Now', data: signedTrending, type: 'GRID' },
      { title: 'Latest Releases', data: signedNew, type: 'GRID' },
      { title: 'Top Movies', data: signedMovies, type: 'GRID' },
      { title: 'Top Series', data: signedSeries, type: 'GRID' }
    ];

    // We still return featured at the top level or as the first item with a flag 
    // but the mobile app might need them as sections[0].
    // Let's return them as a separate property if we want to be clean, 
    // but to avoid breaking the mobile app, we'll put it at the start with a special type.
    
    return [
      { title: 'Hero', data: signedFeatured, type: 'HERO_DATA' },
      ...sections.filter(s => s.data && (s.data as any[]).length > 0)
    ];
  }

  private getPublicCriteria(): any {
    return {
      isActive: true,
      processingStatus: 'READY',
      // Uncomment the following once you run 'npx prisma db push'
      /*
      OR: [
        { scheduledAt: { equals: null } },
        { scheduledAt: { lte: new Date() } }
      ]
      */
    };
  }

  async findAllAdmin(status?: string) {
    const media = await this.prisma.media.findMany({
      where: status ? { processingStatus: status as any } : {},
      include: { 
        episodes: true,
        audioTracks: true,
        subtitleTracks: true
      },
      orderBy: { createdAt: 'desc' }
    });

    const mapped = media.map(m => ({
      ...m,
      thumbnail: m.posterUrl || m.backdropUrl,
    }));

    return Promise.all(mapped.map(m => this.signMediaUrls(m)));
  }

  async findActiveIngestionSessions() {
    const media = await this.prisma.media.findMany({
      where: {
        processingStatus: {
          notIn: ['READY', 'FAILED']
        }
      },
      include: {
        episodes: {
          orderBy: { episodeNumber: 'asc' }
        },
        audioTracks: true,
        subtitleTracks: true
      },
      orderBy: { updatedAt: 'desc' }
    });

    const mapped = media.map(m => ({
      ...m,
      thumbnail: m.posterUrl || m.backdropUrl,
    }));

    return Promise.all(mapped.map(m => this.signMediaUrls(m)));
  }

  async updateAsset(id: string, data: {
    posterUrl?: string;
    backdropUrl?: string;
    masterUrl?: string;
    url?: string;
    thumbnail?: string;
    thumbnailUrl?: string;
    audioTracks?: { name: string; url: string; language?: string; isDefault?: boolean }[];
    subtitleTracks?: { name: string; url: string; language?: string; format?: string }[];
    processingProgress?: number;
    processingStatus?: any;
    processingLog?: string;
    episodeId?: string;
  }) {
    const { episodeId, ...updateData } = data;
    const { standardizeLanguage } = require('../utils/language.utils');

    // Prevent accidental masterUrl pollution with .m3u8 playlist URLs
    if (updateData.masterUrl && updateData.masterUrl.includes('.m3u8')) {
      if (!updateData.url) updateData.url = updateData.masterUrl;
      delete updateData.masterUrl;
    }

    if (episodeId) {
      const updatedEpisode = await this.prisma.episode.update({
        where: { id: episodeId },
        data: {
          ...(updateData.masterUrl !== undefined && { masterUrl: updateData.masterUrl }),
          ...(updateData.url !== undefined && { url: updateData.url }),
          ...(updateData.thumbnail !== undefined && { thumbnail: updateData.thumbnail }),
          ...(updateData.thumbnailUrl !== undefined && { thumbnailUrl: updateData.thumbnailUrl }),
          ...(updateData.processingProgress !== undefined && { processingProgress: updateData.processingProgress }),
          ...(updateData.processingStatus !== undefined && { processingStatus: updateData.processingStatus }),
          ...(updateData.processingLog !== undefined && { processingLog: updateData.processingLog }),
          ...(updateData.audioTracks && updateData.audioTracks.length > 0 && {
            audioTracks: {
              create: updateData.audioTracks.map((t: any) => ({
                name: t.name,
                url: t.url,
                language: standardizeLanguage(t.language || t.name),
                isDefault: t.isDefault || false
              }))
            }
          }),
          ...(updateData.subtitleTracks && updateData.subtitleTracks.length > 0 && {
            subtitleTracks: {
              create: updateData.subtitleTracks.map((t: any) => ({
                name: t.name,
                url: t.url,
                language: standardizeLanguage(t.language || t.name),
                format: t.format || 'vtt'
              }))
            }
          }),
        }
      });

      if (updateData.processingStatus === 'UPLOADED') {
        this.logger.log(`🚀 [INGESTION] Episode ${episodeId} upload complete. Activating pending transcoding jobs.`);
        
        // Find jobs before updating so we can push them to BullMQ
        const pendingJobs = await (this.prisma as any).transcodingJob.findMany({
          where: { episodeId, status: 'UPLOAD_PENDING' }
        });

        await (this.prisma as any).transcodingJob.updateMany({
          where: { episodeId, status: 'UPLOAD_PENDING' },
          data: { status: 'QUEUED' }
        });

        for (const job of pendingJobs) {
          await this.transcodingQueue.add('transcode', { jobId: job.id });
        }
      }

      return updatedEpisode;
    }

    const updatedMedia = await this.prisma.media.update({
      where: { id },
      data: {
        ...(updateData.posterUrl !== undefined && { posterUrl: updateData.posterUrl }),
        ...(updateData.backdropUrl !== undefined && { backdropUrl: updateData.backdropUrl }),
        ...(updateData.masterUrl !== undefined && { masterUrl: updateData.masterUrl }),
        ...(updateData.url !== undefined && { url: updateData.url }),
        ...(updateData.thumbnailUrl !== undefined && { thumbnailUrl: updateData.thumbnailUrl }),
        ...(updateData.processingProgress !== undefined && { processingProgress: updateData.processingProgress }),
        ...(updateData.processingStatus !== undefined && { processingStatus: updateData.processingStatus }),
        ...(updateData.processingLog !== undefined && { processingLog: updateData.processingLog }),
        ...(updateData.audioTracks && updateData.audioTracks.length > 0 && {
          audioTracks: {
            create: updateData.audioTracks.map((t: any) => ({
              name: t.name,
              url: t.url,
              language: standardizeLanguage(t.language || t.name),
              isDefault: t.isDefault || false
            }))
          }
        }),
        ...(updateData.subtitleTracks && updateData.subtitleTracks.length > 0 && {
          subtitleTracks: {
            create: updateData.subtitleTracks.map((t: any) => ({
              name: t.name,
              url: t.url,
              language: standardizeLanguage(t.language || t.name),
              format: t.format || 'vtt'
            }))
          }
        }),
      }
    });

    if (updateData.processingStatus === 'UPLOADED') {
      this.logger.log(`🚀 [INGESTION] Media ${id} upload complete. Activating pending transcoding jobs.`);
      
      const pendingJobs = await (this.prisma as any).transcodingJob.findMany({
        where: { mediaId: id, episodeId: null, status: 'UPLOAD_PENDING' }
      });

      await (this.prisma as any).transcodingJob.updateMany({
        where: { mediaId: id, episodeId: null, status: 'UPLOAD_PENDING' },
        data: { status: 'QUEUED' }
      });

      for (const job of pendingJobs) {
        await this.transcodingQueue.add('transcode', { jobId: job.id });
      }
    }

    return this.signMediaUrls(updatedMedia);
  }


  private signMediaUrls(media: any) {
    if (!media) return media;
    
    // Create a copy to avoid mutating the original
    const signed = { ...media };

    // 1. Resolve primary assets
    const primaryAssets = ['posterUrl', 'backdropUrl', 'logoUrl', 'trailerUrl', 'url', 'thumbnail'];
    for (const key of primaryAssets) {
      if (signed[key]) {
        signed[key] = this.s3Service.getPublicUrl(signed[key]);
      }
    }

    // 3. Resolve Normalized Tracks
    if (signed.audioTracks && Array.isArray(signed.audioTracks)) {
      signed.audioTracks = signed.audioTracks.map(track => ({
        ...track,
        url: this.s3Service.getPublicUrl(track.url)
      }));
    }

    if (signed.subtitleTracks && Array.isArray(signed.subtitleTracks)) {
      signed.subtitleTracks = signed.subtitleTracks.map(track => ({
        ...track,
        url: this.s3Service.getPublicUrl(track.url)
      }));
    }

    // 4. Recursive for episodes
    if (signed.episodes && Array.isArray(signed.episodes)) {
      signed.episodes = signed.episodes.map(ep => this.signMediaUrls(ep));
    }

    // 5. Handle "content" wrapper used in history/continue watching
    if (signed.content) {
      signed.content = this.signMediaUrls(signed.content);
    }

    return signed;
  }

  private async resolveUserId(uid: string): Promise<string | null> {
    if (!uid) return null;
    const user = await this.prisma.user.findUnique({
      where: { uid },
      select: { id: true }
    });
    if (!user) {
      this.logger.warn(`⚠️ [USER_RESOLVE_FAIL] No user found for UID: ${uid}`);
      return null;
    }
    return user.id;
  }

  // --- HELPER UTILITIES ---

  async probeVideoMetadata(url: string): Promise<any> {
    const { standardizeLanguage } = require('../utils/language.utils');

    return new Promise((resolve) => {
      ffmpeg.ffprobe(url, (err, metadata) => {
        if (err) {
          this.logger.error(`❌ [FFPROBE_ERROR] Failed to probe video: ${err.message}`);
          resolve({ duration: 0, languages: ['en'], subtitles: [], format: 'Unknown' });
        } else {
          const duration = Math.round(metadata.format.duration || 0);
          const format = metadata.format.format_name;
          const size = metadata.format.size;
          const bitRate = metadata.format.bit_rate;

          // Detect Resolution
          const videoStream = metadata.streams.find(s => s.codec_type === 'video');
          const width = videoStream?.width;
          const height = videoStream?.height;
          const codec = videoStream?.codec_name;

          // Detect Audio Languages
          const audioStreams = metadata.streams.filter(s => s.codec_type === 'audio');
          const detectedLangs = audioStreams.map(s => {
            const iso = s.tags?.language || 'und';
            return standardizeLanguage(iso);
          });

          // Detect Subtitles
          const subtitleStreams = metadata.streams.filter(s => s.codec_type === 'subtitle');
          const detectedSubs = subtitleStreams.map(s => {
            const iso = s.tags?.language || 'und';
            const title = s.tags?.title || '';
            return {
              language: standardizeLanguage(iso),
              title: title,
              codec: s.codec_name
            };
          });

          // Remove duplicates and filter empty
          const languages = Array.from(new Set(detectedLangs)).filter(l => !!l);

          resolve({ 
            duration, 
            languages: languages.length > 0 ? languages : ['English'],
            subtitles: detectedSubs,
            format,
            size,
            bitRate,
            resolution: width && height ? `${width}x${height}` : 'Unknown',
            codec,
            width,
            height
          });
        }
      });
    });
  }

  async probeLocalFile(path: string): Promise<any> {
    return this.probeVideoMetadata(path);
  }

  private async resolveTarget(id: string, episodeId?: string): Promise<{ mediaId: string, episodeId?: string }> {
    // 1. Check if ID is a Media record
    const media = await this.prisma.media.findUnique({ where: { id }, select: { id: true } });
    if (media) {
      return { mediaId: media.id, episodeId };
    }

    // 2. Check if ID is an Episode record
    const episode = await this.prisma.episode.findUnique({ where: { id }, select: { id: true, mediaId: true } });
    if (episode) {
      return { mediaId: episode.mediaId, episodeId: episode.id };
    }

    throw new NotFoundException('Content not found');
  }

  private async getContentDuration(mediaId: string, episodeId?: string): Promise<number> {
    if (episodeId) {
      const ep = await this.prisma.episode.findUnique({ 
        where: { id: episodeId }, 
        select: { duration: true } 
      });
      return ep?.duration || 0;
    }

    const media = await this.prisma.media.findUnique({ 
      where: { id: mediaId }, 
      select: { duration: true } 
    });
    return media?.duration || 0;
  }

  async getS3Stats(id: string) {
    const target = await this.resolveTarget(id).catch(() => null);
    if (!target) throw new NotFoundException('Content not found');

    const type = target.episodeId ? 'episode' : 'media';
    const contentId = target.episodeId || target.mediaId;
    const prefix = `${type}/${contentId}`;

    const folderStats = await this.s3Service.getFolderSize(prefix);
    
    // Also include other specific assets sizes if possible, but they are usually fast enough
    // We will just return the folder stats which includes the HLS segments
    return {
      size: folderStats.size,
      count: folderStats.count
    };
  }

  async purgeMedia(id: string) {
    const target = await this.resolveTarget(id).catch(() => null);
    if (!target) throw new NotFoundException('Content not found');

    if (target.episodeId) {
      const ep = await this.prisma.episode.findUnique({ where: { id: target.episodeId } });
      if (ep) {
        if (ep.masterUrl) this.s3Service.deleteFile(this.extractS3Key(ep.masterUrl)).catch(() => {});
        if (ep.thumbnail) this.s3Service.deleteFile(this.extractS3Key(ep.thumbnail)).catch(() => {});
        this.s3Service.deleteFolder(`episode/${ep.id}`).catch(() => {});
        await this.prisma.episode.delete({ where: { id: ep.id } });
      }
    } else {
      const media = await this.prisma.media.findUnique({ where: { id: target.mediaId } });
      if (media) {
        if (media.masterUrl) this.s3Service.deleteFile(this.extractS3Key(media.masterUrl)).catch(() => {});
        if (media.posterUrl) this.s3Service.deleteFile(this.extractS3Key(media.posterUrl)).catch(() => {});
        if (media.backdropUrl) this.s3Service.deleteFile(this.extractS3Key(media.backdropUrl)).catch(() => {});
        if (media.logoUrl) this.s3Service.deleteFile(this.extractS3Key(media.logoUrl)).catch(() => {});
        if (media.trailerUrl) this.s3Service.deleteFile(this.extractS3Key(media.trailerUrl)).catch(() => {});
        this.s3Service.deleteFolder(`media/${media.id}`).catch(() => {});
        await this.prisma.media.delete({ where: { id: media.id } });
      }
    }

    return { success: true };
  }

}
