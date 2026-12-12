import { Controller, Get, Post, Put, Patch, Delete, Body, Param, Query, UseInterceptors, UploadedFile, UseGuards, Req, UnauthorizedException } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import 'multer';
import { extname } from 'path';
import * as os from 'os';
import * as fs from 'fs';
import { MediaService } from './media.service';
import { TranscodingService } from './transcoding.service';
import { PrismaService } from '../prisma.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AdminAuthGuard } from '../auth/admin-auth.guard';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';

@Controller('videos')
export class MediaController {
  constructor(
    private readonly mediaService: MediaService,
    private readonly prisma: PrismaService,
  ) {}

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

  @Get('search')
  async search(@Query('q') query: string) {
    const results = await this.mediaService.search(query);
    
    if (query && query.trim().length > 0) {
      await this.mediaService.logSearchQuery(query.trim(), results.length);
    }

    return { success: true, data: results };
  }

  @Get('home')
  async getHomeFeed(@Query('userId') userId: string) {
    const feed = await this.mediaService.getHomeFeed(userId);
    return { success: true, data: feed };
  }

  @Get()
  async getAll(@Query('type') type?: 'MOVIE' | 'SERIES') {
    const media = await this.mediaService.findAll(type);
    return { success: true, data: media };
  }

  @Get(':id')
  async getOne(@Param('id') id: string) {
    const media = await this.mediaService.findOne(id);
    return { success: true, data: media };
  }

  @Get(':id/recommendations')
  async getRecommendations(@Param('id') id: string) {
    const recs = await this.mediaService.getRecommendations(id);
    return { success: true, data: recs };
  }
}

@Controller('admin/videos')
@UseGuards(AdminAuthGuard)
export class MediaAdminController {
  constructor(
    private readonly mediaService: MediaService,
    private readonly transcodingService: TranscodingService,
    private readonly prisma: PrismaService,
    @InjectQueue('transcoding-queue') private transcodingQueue: Queue,
  ) {}
  
  @Get()
  async getAll(@Query('status') status?: string) {
    const media = await this.mediaService.findAllAdmin(status);
    return { success: true, data: media };
  }

  @Get('ingestion-sessions')
  async getIngestionSessions() {
    const sessions = await this.mediaService.findActiveIngestionSessions();
    return { success: true, data: sessions };
  }

  @Patch(':id/assets')
  async updateAsset(@Param('id') id: string, @Body() body: any) {
    const media = await this.mediaService.updateAsset(id, body);
    return { success: true, data: media };
  }

  @Get('jobs')
  async getJobs() {
    const jobs = await this.transcodingService.getAllJobs();
    return { success: true, data: jobs };
  }

  @Get('queues/stats')
  async getQueueStats() {
    const [waiting, active, completed, failed, delayed] = await Promise.all([
      this.transcodingQueue.getWaitingCount(),
      this.transcodingQueue.getActiveCount(),
      this.transcodingQueue.getCompletedCount(),
      this.transcodingQueue.getFailedCount(),
      this.transcodingQueue.getDelayedCount()
    ]);
    return {
      success: true,
      data: { waiting, active, completed, failed, delayed, paused: 0 }
    };
  }

  @Get('queues/jobs')
  async getBullJobs(@Query('type') type: 'waiting' | 'active' | 'completed' | 'failed' | 'delayed') {
    const validType = type || 'waiting';
    let jobs: any[];
    
    // Use state-specific methods for accuracy (getJobs with an array is less reliable per state)
    switch (validType) {
      case 'active':    jobs = await this.transcodingQueue.getActive(0, 100); break;
      case 'waiting':   jobs = await this.transcodingQueue.getWaiting(0, 100); break;
      case 'completed': jobs = await this.transcodingQueue.getCompleted(0, 100); break;
      case 'failed':    jobs = await this.transcodingQueue.getFailed(0, 100); break;
      case 'delayed':   jobs = await this.transcodingQueue.getDelayed(0, 100); break;
      default:          jobs = await this.transcodingQueue.getWaiting(0, 100);
    }

    const mapped = jobs.map(j => ({
      id: j.id,
      name: j.name,
      data: j.data,
      progress: typeof j.progress === 'number' ? j.progress : 0,
      timestamp: j.timestamp,
      attemptsMade: j.attemptsMade,
      failedReason: j.failedReason || null,
      stacktrace: j.stacktrace || null,
      returnvalue: j.returnvalue || null,
      opts: j.opts || null,
      finishedOn: j.finishedOn || null,
      processedOn: j.processedOn || null,
      state: validType
    }));

    return { success: true, data: mapped };
  }

  @Delete('queues/jobs/:id')
  async deleteBullJob(@Param('id') id: string) {
    const job = await this.transcodingQueue.getJob(id);
    if (job) await job.remove();
    return { success: true };
  }

  @Post('queues/jobs/:id/retry')
  async retryBullJob(@Param('id') id: string) {
    const job = await this.transcodingQueue.getJob(id);
    if (job && (await job.isFailed())) {
      await job.retry();
    }
    return { success: true };
  }


  @Post('jobs/:id/retry')
  async retryJob(@Param('id') id: string) {
    await this.transcodingService.retryJob(id);
    return { success: true, message: 'Job reset to pending' };
  }

  @Post('jobs/retry-all-failed')
  async retryAllFailed() {
    const failedJobs = await (this.prisma as any).transcodingJob.findMany({
      where: { status: 'FAILED' }
    });
    for (const job of failedJobs) {
      await this.transcodingService.retryJob(job.id).catch(() => {});
    }
    return { success: true, count: failedJobs.length };
  }

  @Post('queues/clean')
  async cleanQueue() {
    await this.transcodingQueue.clean(0, 100, 'completed');
    await this.transcodingQueue.clean(0, 100, 'failed');
    return { success: true, message: 'Queue cleaned' };
  }

  @Delete('jobs/:id')
  async cancelJob(@Param('id') id: string) {
    await this.transcodingService.cancelJob(id);
    return { success: true, message: 'Job cancelled' };
  }

  @Post(':id/fail-upload')
  async failUpload(@Param('id') id: string, @Body() body: any) {
    const errorMsg = body?.error || 'Upload interrupted by client.';
    
    // Check if media exists
    const media = await this.prisma.media.findUnique({ where: { id } }).catch(() => null);
    if (media) {
      await this.prisma.media.update({
        where: { id },
        data: {
          processingStatus: 'FAILED',
          processingLog: errorMsg
        }
      }).catch(() => {});

      await (this.prisma as any).transcodingJob.updateMany({
        where: { mediaId: id, status: 'UPLOAD_PENDING' },
        data: {
          status: 'FAILED',
          error: errorMsg
        }
      }).catch(() => {});
    }

    // Check if it's an episode ID
    const episode = await this.prisma.episode.findUnique({ where: { id } }).catch(() => null);
    if (episode) {
      await this.prisma.episode.update({
        where: { id },
        data: {
          processingStatus: 'FAILED',
          processingLog: errorMsg
        }
      }).catch(() => {});

      await (this.prisma as any).transcodingJob.updateMany({
        where: { episodeId: id, status: 'UPLOAD_PENDING' },
        data: {
          status: 'FAILED',
          error: errorMsg
        }
      }).catch(() => {});
    }

    return { success: true, message: 'Upload marked as failed' };
  }

  @Get(':id')
  async getOneAdmin(@Param('id') id: string) {
    const media = await this.mediaService.findOne(id);
    return { success: true, data: media };
  }

  @Post('probe')
  @UseInterceptors(FileInterceptor('file', {
    storage: diskStorage({
      destination: os.tmpdir(),
      filename: (req, file, cb) => {
        const randomName = Array(32).fill(null).map(() => (Math.round(Math.random() * 16)).toString(16)).join('');
        return cb(null, `${randomName}${extname(file.originalname)}`);
      }
    })
  }))
  async probe(@UploadedFile() file: Express.Multer.File) {
    if (!file) throw new Error('No file provided');
    try {
      const metadata = await this.mediaService.probeLocalFile(file.path);
      // Clean up after probe
      setTimeout(() => {
        if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
      }, 5000);
      return { success: true, data: metadata };
    } catch (err) {
      if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
      throw err;
    }
  }

  @Post()
  async create(@Body() body: any) {
    const { qualitiesToCreate, ...rest } = body;
    const media: any = await this.mediaService.create(rest);

    if (qualitiesToCreate && qualitiesToCreate.length > 0) {
      if (media.type === 'SERIES' && media.episodes) {
        for (const ep of media.episodes) {
          this.transcodingService.enqueueTranscoding({
            mediaId: media.id,
            episodeId: ep.id,
            qualities: qualitiesToCreate,
            status: ep.masterUrl ? 'QUEUED' : 'UPLOAD_PENDING'
          });
        }
      } else if (media.type === 'MOVIE') {
        this.transcodingService.enqueueTranscoding({
          mediaId: media.id,
          qualities: qualitiesToCreate,
          status: media.masterUrl ? 'QUEUED' : 'UPLOAD_PENDING'
        });
      }
    }

    return { success: true, data: media };
  }

  @Put(':id')
  async update(@Param('id') id: string, @Body() body: any) {
    const { qualitiesToCreate, ...rest } = body;

    // Prevent accidental masterUrl pollution with .m3u8 playlist URLs
    if (rest.masterUrl && rest.masterUrl.includes('.m3u8')) {
      if (!rest.url) rest.url = rest.masterUrl;
      delete rest.masterUrl;
    }
    
    // Fetch the existing media details (including episodes) to compare
    const existing = await this.mediaService.findOne(id).catch(() => null);
    
    const media = await this.mediaService.update(id, rest);

    if (qualitiesToCreate && qualitiesToCreate.length > 0) {
      if ((media as any).type === 'SERIES' && (media as any).episodes) {
        for (const ep of (media as any).episodes) {
          // Find if this episode existed before and what its masterUrl was
          const existingEp = existing?.episodes?.find((e: any) => e.id === ep.id);
          const isMasterValid = ep.masterUrl && !ep.masterUrl.includes('.m3u8');
          const isNewEpisode = !existingEp && isMasterValid;
          const masterUrlChanged = isMasterValid && existingEp && existingEp.masterUrl !== ep.masterUrl;
          const notTranscodedYet = !ep.url && isMasterValid;

          if (isNewEpisode || masterUrlChanged || notTranscodedYet) {
            // Clear the HLS URL so players don't play the stale stream
            await this.prisma.episode.update({
              where: { id: ep.id },
              data: { url: null }
            });
            this.transcodingService.enqueueTranscoding({
              mediaId: id,
              episodeId: ep.id,
              qualities: qualitiesToCreate,
              status: ep.masterUrl ? 'QUEUED' : 'UPLOAD_PENDING'
            });
          }
        }
      } else if ((media as any).type === 'MOVIE') {
        const isMasterValid = (media as any).masterUrl && !(media as any).masterUrl.includes('.m3u8');
        const masterUrlChanged = isMasterValid && existing && existing.masterUrl !== (media as any).masterUrl;
        const notTranscodedYet = !(media as any).url && isMasterValid;
        const isAlreadyActive = existing && (existing.processingStatus === 'PROCESSING' || existing.processingStatus === 'QUEUED');

        if ((masterUrlChanged || notTranscodedYet) && !isAlreadyActive) {
          // Clear the HLS URL so players don't play the stale stream
          await this.prisma.media.update({
            where: { id },
            data: { url: null }
          });
          this.transcodingService.enqueueTranscoding({
            mediaId: id,
            qualities: qualitiesToCreate,
            status: (media as any).masterUrl ? 'QUEUED' : 'UPLOAD_PENDING'
          });
        }
      }
    }

    return { success: true, data: media };
  }

  @Get(':id/s3-stats')
  async getS3Stats(@Param('id') id: string) {
    const stats = await this.mediaService.getS3Stats(id);
    return { success: true, data: stats };
  }

  @Delete(':id')
  async delete(@Param('id') id: string) {
    await this.mediaService.purgeMedia(id);
    return { success: true, message: 'Media permanently purged' };
  }

  @Post(':id/episodes')
  async addEpisode(@Param('id') id: string, @Body() body: any) {
    const episode = await this.mediaService.addEpisode(id, body);
    return { success: true, data: episode };
  }

  @Delete('episodes/:id')
  async deleteEpisode(@Param('id') id: string) {
    await this.mediaService.deleteEpisode(id);
    return { success: true, message: 'Episode deleted' };
  }

  @Get('analytics')
  async getAnalytics() {
    const stats = await this.mediaService.getGlobalAnalytics();
    return { success: true, data: stats };
  }
}

@Controller('watch')
@UseGuards(JwtAuthGuard)
export class WatchController {
  constructor(private readonly mediaService: MediaService) {}

  @Post('start')
  async start(@Req() req: any, @Body() body: { userId: string; mediaId?: string; videoId?: string; episodeId?: string }) {
    if (body.userId !== req.user.uid && body.userId !== req.user.sub) {
      throw new UnauthorizedException('User ID mismatch');
    }
    const id = body.mediaId || body.videoId;
    if (!id) throw new Error('mediaId or videoId is required');
    const ip = req.headers['x-forwarded-for'] || req.ip || '';
    const session = await this.mediaService.startSession(body.userId, id, body.episodeId, ip as string);
    return { success: true, data: session };
  }

  @Post('progress')
  async progress(@Req() req: any, @Body() body: { userId: string; mediaId?: string; videoId?: string; currentPosition: number; episodeId?: string }) {
    if (body.userId !== req.user.uid && body.userId !== req.user.sub) {
      throw new UnauthorizedException('User ID mismatch');
    }
    const id = body.mediaId || body.videoId;
    if (!id) throw new Error('mediaId or videoId is required');
    const session = await this.mediaService.updateProgress(body.userId, id, body.currentPosition, body.episodeId);
    return { success: true, data: session };
  }

  @Post('skip')
  async skip(@Req() req: any, @Body() body: { userId: string; mediaId?: string; videoId?: string; episodeId?: string }) {
    if (body.userId !== req.user.uid && body.userId !== req.user.sub) {
      throw new UnauthorizedException('User ID mismatch');
    }
    const id = body.mediaId || body.videoId;
    if (!id) throw new Error('mediaId or videoId is required');
    await this.mediaService.recordSkip(body.userId, id, body.episodeId);
    return { success: true };
  }

  /**
   * P1.4 — Lightweight heartbeat: keeps session alive without full progress math.
   * Mobile app calls this every ~30s. Admin dashboard uses lastSeenAt to show live sessions.
   * Body: { userId, mediaId, episodeId? }
   */
  @Post('heartbeat')
  async heartbeat(@Req() req: any, @Body() body: { userId: string; mediaId?: string; videoId?: string; episodeId?: string }) {
    if (body.userId !== req.user.uid && body.userId !== req.user.sub) {
      throw new UnauthorizedException('User ID mismatch');
    }
    const id = body.mediaId || body.videoId;
    if (!id || !body.userId) return { success: true }; // Idempotent — never fail the player
    const result = await this.mediaService.heartbeat(body.userId, id, body.episodeId);
    return { success: true, data: result };
  }

  @Get('stats/:userId')
  async getStats(@Req() req: any, @Param('userId') userId: string) {
    if (userId !== req.user.uid && userId !== req.user.sub) {
      throw new UnauthorizedException('User ID mismatch');
    }
    const stats = await this.mediaService.getWatchStats(userId);
    return { success: true, data: stats };
  }

  @Get('continue/:userId')
  async getContinueWatching(@Req() req: any, @Param('userId') userId: string) {
    if (userId !== req.user.uid && userId !== req.user.sub) {
      throw new UnauthorizedException('User ID mismatch');
    }
    const sessions = await this.mediaService.getContinueWatching(userId);
    return { success: true, data: sessions };
  }

  @Get('history/:userId')
  async getWatchHistory(@Req() req: any, @Param('userId') userId: string) {
    if (userId !== req.user.uid && userId !== req.user.sub) {
      throw new UnauthorizedException('User ID mismatch');
    }
    const sessions = await this.mediaService.getWatchHistory(userId);
    return { success: true, data: sessions };
  }

  @Post('history/clear')
  async clearHistory(@Req() req: any, @Body() body: { userId: string }) {
    if (body.userId !== req.user.uid && body.userId !== req.user.sub) {
      throw new UnauthorizedException('User ID mismatch');
    }
    await this.mediaService.clearHistory(body.userId);
    return { success: true, message: 'History cleared' };
  }

  @Post('history/remove')
  async removeHistoryItem(@Req() req: any, @Body() body: { userId: string; mediaId: string; episodeId?: string }) {
    if (body.userId !== req.user.uid && body.userId !== req.user.sub) {
      throw new UnauthorizedException('User ID mismatch');
    }
    await this.mediaService.removeHistoryItem(body.userId, body.mediaId, body.episodeId);
    return { success: true, message: 'Item removed from history' };
  }
}
