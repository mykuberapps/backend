import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { S3Service } from '../s3/s3.service';
import { SentryService } from '../admin/sentry.service';
import ffmpeg from 'fluent-ffmpeg';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { v4 as uuidv4 } from 'uuid';
import axios from 'axios';
import { promisify } from 'util';
import { pipeline } from 'stream';
import { OnModuleInit } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';

const ffmpegInstaller = require('@ffmpeg-installer/ffmpeg');
const ffprobeInstaller = require('@ffprobe-installer/ffprobe');

ffmpeg.setFfmpegPath(ffmpegInstaller.path);
ffmpeg.setFfprobePath(ffprobeInstaller.path);

const streamPipeline = promisify(pipeline);

interface TranscodeOptions {
  mediaId: string;
  episodeId?: string;
  qualities: string[]; // ['480p', '720p']
  sidecarSubtitles?: { lang: string; name: string; url: string }[];
  sidecarAudio?: { lang: string; name: string; url: string }[];
  status?: any;
}

const QUALITY_CONFIGS: Record<string, { width: number; height: number; bitrate: string; bitrateNum: number }> = {
  '720p': { width: 1280, height: 720, bitrate: '2800k', bitrateNum: 2800000 },
  '480p': { width: 854, height: 480, bitrate: '1400k', bitrateNum: 1400000 },
};

@Injectable()
export class TranscodingService implements OnModuleInit {
  private readonly logger = new Logger(TranscodingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly s3Service: S3Service,
    private readonly sentryService: SentryService,
    @InjectQueue('transcoding-queue') private transcodingQueue: Queue,
  ) {}

  async onModuleInit() {
    this.logger.log('👷 [TRANSCODER_ENGINE] Transcoding service initialized with BullMQ.');
  }

  async executeJob(job: any) {
    this.logger.log(`🚀 [TRANSCODER_ENGINE] Job ${job.id} started.`);

    try {
      const item = job.episodeId 
        ? await this.prisma.episode.findUnique({ 
            where: { id: job.episodeId },
            include: { audioTracks: true, subtitleTracks: true }
          })
        : await this.prisma.media.findUnique({ 
            where: { id: job.mediaId },
            include: { audioTracks: true, subtitleTracks: true }
          });

      if (!item) throw new Error('Source asset vanished during queue wait');

      const sidecarSubtitles = (item as any).subtitleTracks?.map((t: any) => ({
        lang: t.language,
        name: t.name,
        url: t.url
      })) || [];

      const sidecarAudio = (item as any).audioTracks?.map((t: any) => ({
        lang: t.language,
        name: t.name,
        url: t.url
      })) || [];

      await this.startTranscoding({
        mediaId: job.mediaId,
        episodeId: job.episodeId || undefined,
        qualities: job.qualities as string[],
        sidecarSubtitles,
        sidecarAudio
      });

      // startTranscoding sets status to READY already via updateStatus.
      // Update the transcodingJob DB record to match.
      await (this.prisma as any).transcodingJob.update({
        where: { id: job.id },
        data: { status: 'READY', error: null }
      }).catch((e: any) => {
        if (e.code !== 'P2025') this.logger.error(`Failed to mark job READY: ${e.message}`);
      });

      this.logger.log(`✅ [TRANSCODER_ENGINE] Job ${job.id} completed successfully.`);
    } catch (err: any) {
      this.logger.error(`❌ [TRANSCODER_ENGINE] Job ${job.id} failed: ${err.message}`);
      
      // Report transcoding worker exception to the database
      this.sentryService.reportError(
        'backend',
        `TranscodingJobFailed: ${err.message || 'Unknown Transcoder Error'}`,
        `Job ${job.id} in TranscodingService.executeJob`,
        err.stack,
        'fatal'
      ).catch(dbErr => this.logger.error(`Failed to record worker exception: ${dbErr.message}`));
      
      // Update the DB job record to FAILED
      const isFatal = [
        'Master URL not found',
        'Source asset vanished during queue wait',
        'JobCancelledError',
        'Cannot transcode an HLS playlist'
      ].some(msg => err.message?.includes(msg));

      await (this.prisma as any).transcodingJob.update({
        where: { id: job.id },
        data: { 
          status: 'FAILED',
          error: err.message?.substring(0, 2000) // cap at 2000 chars
        }
      }).catch((e: any) => {
        if (e.code === 'P2025') {
          this.logger.warn(`⚠️ Job ${job.id} was deleted before failure could be recorded.`);
        }
      });

      // Re-throw so BullMQ marks this as a failed job in Redis too.
      // This is critical for the Redis dashboard to show correct state.
      throw err;
    }
  }

  async enqueueTranscoding(options: TranscodeOptions) {
    const jobStatus = options.status || 'QUEUED';
    this.logger.log(`📥 [TRANSCODER_QUEUE] Enqueueing job for ${options.episodeId ? 'EPISODE' : 'MEDIA'}: ${options.episodeId || options.mediaId} with status ${jobStatus}`);

    // Safety guard: Check if item already has .m3u8 as masterUrl or is an invalid transcode candidate
    if (jobStatus === 'QUEUED') {
      const targetItem = options.episodeId
        ? await this.prisma.episode.findUnique({ where: { id: options.episodeId } })
        : await this.prisma.media.findUnique({ where: { id: options.mediaId } });
      if (targetItem?.masterUrl && targetItem.masterUrl.includes('.m3u8')) {
        this.logger.warn(`⚠️ [TRANSCODER_QUEUE] Skipped enqueueing job for ${options.episodeId ? 'EPISODE' : 'MEDIA'} ${options.episodeId || options.mediaId}: masterUrl is already an HLS playlist (${targetItem.masterUrl})`);
        return null;
      }
    }
    
    if (jobStatus === 'QUEUED') {
      if (options.episodeId) {
        await this.prisma.episode.update({
          where: { id: options.episodeId },
          data: { processingStatus: 'QUEUED' }
        });
      } else {
        await this.prisma.media.update({
          where: { id: options.mediaId },
          data: { processingStatus: 'QUEUED' }
        });
      }
    }

    const createdJob = await (this.prisma as any).transcodingJob.create({
      data: {
        mediaId: options.mediaId,
        episodeId: options.episodeId || null,
        qualities: options.qualities,
        status: jobStatus,
        priority: 0
      }
    });

    if (jobStatus === 'QUEUED') {
      await this.transcodingQueue.add('transcode', { jobId: createdJob.id });
    }

    return createdJob;
  }

  async getAllJobs() {
    const jobs = await (this.prisma as any).transcodingJob.findMany({
      orderBy: { createdAt: 'desc' },
      take: 50
    });

    // Manually attach titles and processing logs to make it readable for admins
    return Promise.all(jobs.map(async (job: any) => {
      let title = 'Unknown';
      let processingLog: string | null = null;
      let parentStatus = 'UPLOAD_PENDING';
      let progress = 0;
      if (job.episodeId) {
        const ep = await this.prisma.episode.findUnique({ 
          where: { id: job.episodeId },
          select: { title: true, processingLog: true, processingStatus: true, processingProgress: true }
        });
        title = ep?.title || 'Unknown Episode';
        processingLog = ep?.processingLog || null;
        parentStatus = ep?.processingStatus || 'UPLOAD_PENDING';
        progress = ep?.processingProgress || 0;
      } else {
        const media = await this.prisma.media.findUnique({
          where: { id: job.mediaId },
          select: { title: true, processingLog: true, processingStatus: true, processingProgress: true }
        });
        title = media?.title || 'Unknown Media';
        processingLog = media?.processingLog || null;
        parentStatus = media?.processingStatus || 'UPLOAD_PENDING';
        progress = media?.processingProgress || 0;
      }

      // Reconcile stale/interrupted upload states automatically
      if (job.status === 'UPLOAD_PENDING') {
        if (parentStatus === 'FAILED') {
          job.status = 'FAILED';
          job.error = processingLog || 'Upload failed or cancelled.';
          await (this.prisma as any).transcodingJob.update({
            where: { id: job.id },
            data: { status: 'FAILED', error: job.error }
          }).catch(() => {});
        } else if (parentStatus === 'UPLOADING' && (Date.now() - new Date(job.updatedAt || job.createdAt).getTime()) > 5 * 60 * 1000) {
          job.status = 'FAILED';
          job.error = 'Upload timed out or abandoned by client.';
          parentStatus = 'FAILED';
          await (this.prisma as any).transcodingJob.update({
            where: { id: job.id },
            data: { status: 'FAILED', error: job.error }
          }).catch(() => {});
          if (job.episodeId) {
            await this.prisma.episode.update({
              where: { id: job.episodeId },
              data: { processingStatus: 'FAILED', processingLog: job.error }
            }).catch(() => {});
          } else if (job.mediaId) {
            await this.prisma.media.update({
              where: { id: job.mediaId },
              data: { processingStatus: 'FAILED', processingLog: job.error }
            }).catch(() => {});
          }
        }
      }

      return { ...job, title, processingLog, parentStatus, progress };
    }));
  }

  async retryJob(id: string) {
    const job = await (this.prisma as any).transcodingJob.findUnique({ where: { id } });
    if (!job) throw new Error(`Job ${id} not found`);

    // Update media/episode status first
    if (job.episodeId) {
      await this.prisma.episode.update({
        where: { id: job.episodeId },
        data: { processingStatus: 'QUEUED', processingLog: null, processingProgress: 0 }
      });
    } else {
      await this.prisma.media.update({
        where: { id: job.mediaId },
        data: { processingStatus: 'QUEUED', processingLog: null, processingProgress: 0 }
      });
    }

    const updatedJob = await (this.prisma as any).transcodingJob.update({
      where: { id },
      data: { 
        status: 'QUEUED',
        error: null
      }
    });

    // Add new BullMQ job. Use jobId-based deduplication key so the same
    // DB job can't queue twice.
    await this.transcodingQueue.add(
      'transcode',
      { jobId: id },
      { jobId: `retry:${id}:${Date.now()}` } // unique key per retry attempt
    );

    return updatedJob;
  }

  async cancelJob(id: string) {
    const job = await (this.prisma as any).transcodingJob.findUnique({ where: { id } });
    if (!job) return;

    try {
      // Remove BullMQ job from Redis queue
      const bullJob = await this.transcodingQueue.getJob(id);
      if (bullJob) {
        await bullJob.remove().catch(() => {});
      }

      // Safely update entity state without deleting the media or raw S3 assets
      if (job.episodeId) {
        await this.prisma.episode.update({
          where: { id: job.episodeId },
          data: { 
            processingStatus: 'FAILED',
            processingLog: 'Transcoding job cancelled by administrator.'
          }
        }).catch(() => {});
      } else if (job.mediaId) {
        await this.prisma.media.update({
          where: { id: job.mediaId },
          data: { 
            processingStatus: 'FAILED',
            processingLog: 'Transcoding job cancelled by administrator.'
          }
        }).catch(() => {});
      }
    } catch (e) {
      this.logger.error(`Failed to safely cancel job ${id}`, e);
    }

    return (this.prisma as any).transcodingJob.delete({
      where: { id }
    }).catch(() => {});
  }


  async startTranscoding(options: TranscodeOptions) {
    const { mediaId, episodeId, qualities } = options;
    const id = episodeId || mediaId;
    const type = episodeId ? 'EPISODE' : 'MEDIA';
    const tempDir = path.join(process.cwd(), '.tmp', `kuber-transcode-${uuidv4()}`);

    this.logger.log(`🚀 [TRANSCODER] Starting job for ${type}: ${id} with qualities: ${qualities.join(', ')}`);

    try {
      await this.updateStatus(id, type, 'PROCESSING', 'Initializing transcoding pipeline...');

      const item = type === 'MEDIA' 
        ? await this.prisma.media.findUnique({ where: { id: mediaId } })
        : await this.prisma.episode.findUnique({ where: { id: episodeId } });

      if (!item || !item.masterUrl) throw new Error('Master URL not found');
      if (item.masterUrl.includes('.m3u8')) throw new Error('Cannot transcode an HLS playlist (masterUrl must be a raw video file)');

      fs.mkdirSync(tempDir, { recursive: true });

      // 4. Local Master Buffering
      const localMasterPath = path.join(tempDir, `master-source-${uuidv4()}`);
      this.logger.log(`📥 [TRANSCODER] Buffering master asset...`);
      this.updateStatus(id, type, 'PROCESSING', 'Buffering master asset...', 10);
      
      const response = await axios({ method: 'GET', url: item.masterUrl, responseType: 'stream' });
      await streamPipeline(response.data, fs.createWriteStream(localMasterPath));
      
      const stats = fs.statSync(localMasterPath);
      const masterSize = stats.size;
      this.logger.log(`📥 [TRANSCODER] Buffered master size: ${Math.round(masterSize / 1024 / 1024)}MB`);

      // 4.5 Probe Audio Tracks
      const audioStreams = await this.probeAudioStreams(localMasterPath);
      this.logger.log(`🎧 [TRANSCODER] Detected ${audioStreams.length} embedded audio tracks`);

      // 5. Sequential Video Transcoding (No Audio)
      this.logger.log(`⚙️ [TRANSCODER] Optimizing cinematic video tiers...`);
      for (let i = 0; i < qualities.length; i++) {
        const q = qualities[i];
        const base = 30 + (i / qualities.length) * 40;
        const weight = 40 / qualities.length;
        
        await this.runSingleHls(localMasterPath, tempDir, q, i, true, (subP) => {
          const currentTotal = base + (subP / 100) * weight;
          this.updateStatus(id, type, 'PROCESSING', `Optimizing ${q} cinematic tier... ${subP}%`, Math.round(currentTotal));
        });
      }

      // 5.5 Audio Transcoding (Embedded + Sidecar)
      this.logger.log(`🎵 [TRANSCODER] Optimizing localized audio tiers...`);
      for (let i = 0; i < audioStreams.length; i++) {
        await this.runAudioHls(localMasterPath, tempDir, audioStreams[i], i);
      }

      // Process sidecar audio
      if (options.sidecarAudio && options.sidecarAudio.length > 0) {
        this.logger.log(`📎 [TRANSCODER] Processing ${options.sidecarAudio.length} sidecar audio tracks...`);
        for (const sub of options.sidecarAudio) {
          try {
            if (!sub.url) {
              this.logger.warn(`⚠️ [TRANSCODER] Ignored sidecar audio track missing URL: ${sub.name}`);
              continue;
            }
            const audioSlug = sub.name.toLowerCase().replace(/\s+/g, '_');
            const audioDir = path.join(tempDir, `audio_${audioSlug}`);
            fs.mkdirSync(audioDir, { recursive: true });

            const audioSourcePath = path.join(tempDir, `source_audio_${audioSlug}_${uuidv4()}`);
            const audioResponse = await axios({ method: 'GET', url: sub.url, responseType: 'stream' });
            await streamPipeline(audioResponse.data, fs.createWriteStream(audioSourcePath));

            this.logger.log(`⚙️ [TRANSCODER] Converting sidecar audio to HLS: ${sub.name}`);
            await new Promise((resolve, reject) => {
              ffmpeg(audioSourcePath)
                .audioCodec('aac')
                .audioBitrate('128k')
                .addOption('-f', 'hls')
                .addOption('-hls_time', '4')
                .addOption('-hls_playlist_type', 'vod')
                .addOption('-hls_flags', 'independent_segments')
                .addOption('-hls_segment_filename', path.join(audioDir, 'seg_%03d.ts').replace(/\\/g, '/'))
                .output(path.join(audioDir, 'index.m3u8').replace(/\\/g, '/'))
                .on('end', () => resolve(null))
                .on('error', (err, stdout, stderr) => reject(new Error(`${err.message}\n\nFFmpeg Output:\n${stderr || 'No stderr output'}`)))
                .run();
            });

            audioStreams.push({
              index: -1, // Sidecar
              lang: sub.lang,
              name: sub.name
            });
          } catch (err) {
            this.logger.error(`❌ [TRANSCODER] Failed to process sidecar audio: ${sub.name}`, err);
          }
        }
      }

      // 5.6 Subtitle Extraction & Processing
      const { valid: embeddedSubtitles, ignoredCount } = await this.probeSubtitleStreams(localMasterPath);
      this.logger.log(`📜 [TRANSCODER] Found ${embeddedSubtitles.length} embedded subtitle tracks`);
      
      if (ignoredCount > 0) {
        await this.updateStatus(id, type, 'PROCESSING', `⚠️ Skipped ${ignoredCount} incompatible image-based subtitle tracks (PGS/VobSub). Only text-based subtitles are supported.`);
      }
      
      const allSubtitles = [...embeddedSubtitles];
      
      // Process embedded subs
      for (let i = 0; i < embeddedSubtitles.length; i++) {
        await this.runSubtitleHls(localMasterPath, tempDir, embeddedSubtitles[i], i);
      }

      // Process sidecar subs
      if (options.sidecarSubtitles && options.sidecarSubtitles.length > 0) {
        this.logger.log(`📎 [TRANSCODER] Processing ${options.sidecarSubtitles.length} sidecar subtitle tracks...`);
        for (const sub of options.sidecarSubtitles) {
          try {
            if (!sub.url) {
              this.logger.warn(`⚠️ [TRANSCODER] Ignored sidecar subtitle track missing URL: ${sub.name}`);
              continue;
            }
            const subSlug = `${sub.name.toLowerCase().replace(/\s+/g, '_')}_sidecar`;
            const subDir = path.join(tempDir, `sub_${subSlug}`);
            fs.mkdirSync(subDir, { recursive: true });
            
            // Download and convert to VTT/HLS
            const subSourcePath = path.join(tempDir, `source_${subSlug}_${uuidv4()}`);
            const subResponse = await axios({ method: 'GET', url: sub.url, responseType: 'stream' });
            await streamPipeline(subResponse.data, fs.createWriteStream(subSourcePath));
            
            this.logger.log(`⚙️ [TRANSCODER] Converting sidecar sub to HLS: ${sub.name}`);
            await new Promise((resolve, reject) => {
              ffmpeg(subSourcePath)
                .addOption('-c:s', 'webvtt')
                .addOption('-f', 'hls')
                .addOption('-hls_time', '10')
                .addOption('-hls_playlist_type', 'vod')
                .addOption('-hls_segment_filename', path.join(subDir, 'seg_%d.vtt').replace(/\\/g, '/'))
                .output(path.join(subDir, 'index.m3u8'))
                .on('end', () => resolve(null))
                .on('error', (err, stdout, stderr) => reject(new Error(`${err.message}\n\nFFmpeg Output:\n${stderr || 'No stderr output'}`)))
                .run();
            });
            
            allSubtitles.push({
              index: -1, // Sidecar
              lang: sub.lang,
              name: sub.name,
              codec: 'webvtt'
            });
          } catch (err) {
            this.logger.error(`❌ [TRANSCODER] Failed to process sidecar sub: ${sub.name}`, err);
          }
        }
      }

      // 5.8 Generate Thumbnail
      this.logger.log(`🖼️ [TRANSCODER] Extracting video thumbnail...`);
      const localThumbPath = path.join(tempDir, 'thumbnail.jpg');
      try {
        await new Promise((resolve, reject) => {
          ffmpeg(localMasterPath)
            .seekInput('00:00:05') // extract frame at 5 seconds
            .frames(1)
            .output(localThumbPath)
            .on('end', () => resolve(null))
            .on('error', (err) => reject(err))
            .run();
        });
      } catch (err) {
        this.logger.warn(`⚠️ [TRANSCODER] Failed to generate thumbnail: ${err.message}`);
      }

      // 6. Generate Master HLS Manifest
      this.logger.log(`📝 [TRANSCODER] Generating Master HLS manifest...`);
      this.createMasterManifest(tempDir, qualities, audioStreams, allSubtitles);

      // 6.5 P1.3 — Validate HLS manifest before upload
      this.logger.log(`🔍 [MANIFEST_VALIDATOR] Validating HLS output integrity...`);
      await this.validateHlsOutput(tempDir, qualities, audioStreams, allSubtitles, id, type);

      // 7. Upload all generated assets to S3
      this.logger.log(`📤 [TRANSCODER] Syncing optimized segments to cloud...`);
      this.updateStatus(id, type, 'PROCESSING', 'Syncing optimized segments to cloud...', 90);
      const uploadResults = await this.uploadHlsStudioToS3(tempDir, `${type.toLowerCase()}/${id}`, id, type);
      const masterPlaylistUrl = uploadResults.url;


      // 5.7 Get Metadata & Duration
      const videoMeta = await new Promise<any>((resolve) => {
        ffmpeg.ffprobe(localMasterPath, (err, metadata) => {
          if (err || !metadata) {
            resolve({ duration: 0, codec: null, width: null, height: null, bitrate: null });
          } else {
            const duration = Math.round(metadata.format.duration || 0);
            const bitrate = metadata.format.bit_rate ? Number(metadata.format.bit_rate) : null;
            const videoStream = metadata.streams.find(s => s.codec_type === 'video');
            resolve({
              duration,
              codec: videoStream?.codec_name || null,
              width: videoStream?.width || null,
              height: videoStream?.height || null,
              bitrate
            });
          }
        });
      });

      // 8. Map results for DB
      const finalData: any = {
        url: masterPlaylistUrl,
        thumbnailUrl: uploadResults.thumbnailUrl || null,
        duration: videoMeta.duration,
        codec: videoMeta.codec,
        width: videoMeta.width,
        height: videoMeta.height,
        bitrate: videoMeta.bitrate,
        size: BigInt(masterSize),
        processingStatus: 'READY' as any,
        processingProgress: 100,
        processingLog: `Cinematic multi-tier transcoding completed with ${audioStreams.length} audio and ${allSubtitles.length} subtitle tracks.`
      };

      if (type === 'MEDIA') {
        const { standardizeLanguage } = require('../utils/language.utils');
        await this.prisma.$transaction([
          // Clear old tracks
          this.prisma.audioTrack.deleteMany({ where: { mediaId: id } }),
          this.prisma.subtitleTrack.deleteMany({ where: { mediaId: id } }),
          // Update Media
          this.prisma.media.update({ where: { id }, data: finalData }),
          // Create Audio Tracks
          ...Object.entries(uploadResults.languages).map(([name, url]) => 
            this.prisma.audioTrack.create({
              data: {
                mediaId: id,
                name,
                url: url as string,
                language: standardizeLanguage(name),
                isDefault: name.toLowerCase().includes('en') || name.toLowerCase().includes('eng')
              }
            })
          ),
          // Create Subtitle Tracks (Using HLS subtitles playlist)
          ...Object.entries(uploadResults.subtitles).map(([name, url]) => 
            this.prisma.subtitleTrack.create({
              data: {
                mediaId: id,
                name,
                url: url as string,
                language: standardizeLanguage(name),
                format: 'm3u8'
              }
            })
          )
        ]);
      } else {
        const { standardizeLanguage } = require('../utils/language.utils');
        await this.prisma.$transaction([
          // Clear old tracks
          this.prisma.audioTrack.deleteMany({ where: { episodeId: id } }),
          this.prisma.subtitleTrack.deleteMany({ where: { episodeId: id } }),
          // Update Episode
          this.prisma.episode.update({ where: { id }, data: finalData }),
          // Create Audio Tracks
          ...Object.entries(uploadResults.languages).map(([name, url]) => 
            this.prisma.audioTrack.create({
              data: {
                episodeId: id,
                name,
                url: url as string,
                language: standardizeLanguage(name),
                isDefault: name.toLowerCase().includes('en') || name.toLowerCase().includes('eng')
              }
            })
          ),
          // Create Subtitle Tracks (Using HLS subtitles playlist)
          ...Object.entries(uploadResults.subtitles).map(([name, url]) => 
            this.prisma.subtitleTrack.create({
              data: {
                episodeId: id,
                name,
                url: url as string,
                language: standardizeLanguage(name),
                format: 'm3u8'
              }
            })
          )
        ]);
        
        const episode = item as any;
        const allEpisodes = await this.prisma.episode.findMany({
          where: { mediaId: episode.mediaId }
        });
        
        const allReady = allEpisodes.every(ep => ep.processingStatus === 'READY');
        if (allReady) {
          this.logger.log(`🎊 [TRANSCODER] All episodes READY for Media: ${episode.mediaId}. Marking Media as READY.`);
          await this.prisma.media.update({
            where: { id: episode.mediaId },
            data: { 
              processingStatus: 'READY',
              processingProgress: 100,
              processingLog: 'All episodic assets have been successfully optimized and are ready for distribution.'
            }
          });
        }
      }

      // 9. Automated Master Cleanup
      if (item.masterUrl) {
        this.s3Service.deleteFile(this.extractS3Key(item.masterUrl)).catch(() => {});
        if (type === 'MEDIA') await this.prisma.media.update({ where: { id }, data: { masterUrl: null } });
        else await this.prisma.episode.update({ where: { id }, data: { masterUrl: null } });
      }

      fs.rmSync(tempDir, { recursive: true, force: true });
      this.logger.log(`✅ [TRANSCODER] Studio Job completed for ${id}`);

    } catch (error) {
      this.logger.error(`❌ [TRANSCODER_ERROR] Job failed for ${id}:`, error);
      await this.updateStatus(id, type, 'FAILED', error.message);
      throw error; // Rethrow to let processNextJob handle attempts
    } finally {
      try {
        if (fs.existsSync(tempDir)) {
          fs.rmSync(tempDir, { recursive: true, force: true });
          this.logger.log(`🧹 [TRANSCODER] Cleaned up temporary studio: ${tempDir}`);
        }
      } catch (cleanupError) {
        this.logger.error(`⚠️ [TRANSCODER] Cleanup failed for ${tempDir}:`, cleanupError);
      }
    }
  }

  /**
   * P1.3 — HLS Manifest Validator
   * Runs after createMasterManifest() and before S3 upload.
   * Throws on critical failures so the job is marked FAILED with a useful diagnostic.
   */
  private async validateHlsOutput(
    tempDir: string,
    qualities: string[],
    audioStreams: any[],
    subtitles: any[],
    id: string,
    type: string,
  ): Promise<void> {
    const errors: string[] = [];
    const warnings: string[] = [];

    // 1. Master manifest must exist
    const masterPath = path.join(tempDir, 'master.m3u8');
    if (!fs.existsSync(masterPath)) {
      throw new Error('[MANIFEST_VALIDATOR] master.m3u8 was not created. Manifest generation failed.');
    }

    const masterContent = fs.readFileSync(masterPath, 'utf8');

    // 2. Master must contain at least one EXT-X-STREAM-INF (video stream entry)
    const streamInfMatches = masterContent.match(/#EXT-X-STREAM-INF/g);
    if (!streamInfMatches || streamInfMatches.length === 0) {
      throw new Error('[MANIFEST_VALIDATOR] master.m3u8 contains no EXT-X-STREAM-INF entries. No video streams were produced.');
    }

    this.logger.log(`✅ [MANIFEST_VALIDATOR] Master manifest has ${streamInfMatches.length} stream entries.`);

    // 3. Each quality stream directory must have a playlist with at least one segment
    for (let i = 0; i < qualities.length; i++) {
      const streamDir = path.join(tempDir, `stream_${i}`);
      const streamPlaylist = path.join(streamDir, 'index.m3u8');

      if (!fs.existsSync(streamPlaylist)) {
        errors.push(`[MANIFEST_VALIDATOR] Stream playlist missing: stream_${i}/index.m3u8 (quality: ${qualities[i]})`);
        continue;
      }

      const streamContent = fs.readFileSync(streamPlaylist, 'utf8');
      const segmentCount = (streamContent.match(/#EXTINF/g) || []).length;

      if (segmentCount === 0) {
        errors.push(`[MANIFEST_VALIDATOR] Stream playlist stream_${i}/index.m3u8 has 0 segments — transcoding produced no output for ${qualities[i]}.`);
      } else {
        this.logger.log(`✅ [MANIFEST_VALIDATOR] ${qualities[i]}: ${segmentCount} segments.`);
      }
    }

    // 4. Audio stream directories must exist (non-fatal — warn only)
    for (const stream of audioStreams) {
      if (stream.index === -1) continue; // sidecar handled separately
      const audioDir = path.join(tempDir, `audio_${stream.name.toLowerCase().replace(/\s+/g, '_')}`);
      if (!fs.existsSync(audioDir) || !fs.existsSync(path.join(audioDir, 'index.m3u8'))) {
        warnings.push(`[MANIFEST_VALIDATOR] Audio track "${stream.name}" playlist is missing. It will not be included.`);
      }
    }

    // 5. Subtitle directories must exist (non-fatal — warn only)
    for (let i = 0; i < subtitles.length; i++) {
      const sub = subtitles[i];
      const subSlug = `${sub.name.toLowerCase().replace(/\s+/g, '_')}_${i}`;
      const subDir = path.join(tempDir, `sub_${subSlug}`);
      if (!fs.existsSync(subDir) || !fs.existsSync(path.join(subDir, 'index.m3u8'))) {
        warnings.push(`[MANIFEST_VALIDATOR] Subtitle track "${sub.name}" playlist is missing. It will not be included.`);
      }
    }

    // Log warnings (non-blocking)
    for (const w of warnings) {
      this.logger.warn(`⚠️ ${w}`);
    }

    // Throw on critical errors (blocks upload)
    if (errors.length > 0) {
      const message = errors.join(' | ');
      this.logger.error(`❌ [MANIFEST_VALIDATOR] Critical validation failures for ${type}:${id}:\n${errors.join('\n')}`);
      throw new Error(message);
    }

    this.logger.log(`✅ [MANIFEST_VALIDATOR] All critical checks passed. Proceeding to S3 upload.`);
  }

  private extractS3Key(url: string): string {
    try {
      const parts = url.split('.amazonaws.com/');
      return parts.length > 1 ? parts[1] : url;
    } catch (e) {
      return url;
    }
  }


  private async runSingleHls(input: string, outputDir: string, quality: string, index: number, videoOnly = false, onProgress?: (p: number) => void): Promise<void> {
    const config = QUALITY_CONFIGS[quality as keyof typeof QUALITY_CONFIGS];
    if (!config) throw new Error(`Unsupported quality profile: ${quality}`);

    const streamDir = path.join(outputDir, `stream_${index}`);
    fs.mkdirSync(streamDir, { recursive: true });

    let lastUpdate = 0;

    return new Promise((resolve, reject) => {
      const command = ffmpeg(input)
        .addOption('-preset', 'fast') // Improved from ultrafast for better quality/size ratio
        .addOption('-threads', '0')
        .size(`${config.width}x${config.height}`)
        .videoCodec('libx264')
        .videoBitrate(config.bitrate)
        .addOption('-profile:v', 'main') // Better compatibility/quality
        .addOption('-level', '3.1')
        .addOption('-g', '48') // Keyframe interval (2 seconds for 24fps)
        .addOption('-keyint_min', '48')
        .addOption('-sc_threshold', '0')
        .addOption('-pix_fmt', 'yuv420p') // Standard for mobile
        .on('progress', (p) => {
          const percent = Math.round(p.percent || 0);
          if (percent > lastUpdate + 2 && onProgress) {
            lastUpdate = percent;
            onProgress(percent);
          }
        });

      if (videoOnly) command.addOption('-an');
      else {
        command.audioCodec('aac').audioBitrate('128k').audioChannels(2);
      }

      command
        .addOption('-f', 'hls')
        .addOption('-hls_time', '4') // 4 second segments
        .addOption('-hls_playlist_type', 'vod')
        .addOption('-hls_flags', 'independent_segments')
        .addOption('-hls_segment_filename', path.join(streamDir, 'seg_%03d.ts').replace(/\\/g, '/'))
        .output(path.join(streamDir, 'index.m3u8').replace(/\\/g, '/'))
        .on('end', () => resolve())
        .on('error', (err, stdout, stderr) => reject(new Error(`${err.message}\n\nFFmpeg Output:\n${stderr || 'No stderr output'}`)))
        .run();
    });
  }

  private async runAudioHls(input: string, outputDir: string, stream: any, index: number): Promise<void> {
    const audioDir = path.join(outputDir, `audio_${stream.name.toLowerCase().replace(/\s+/g, '_')}`);
    fs.mkdirSync(audioDir, { recursive: true });

    return new Promise(async (resolve, reject) => {
      try {
        await new Promise((res, rej) => {
          ffmpeg(input)
            .addOption('-vn')
            .addOption('-map', `0:${stream.index}`)
            .audioCodec('aac')
            .audioBitrate('128k')
            .addOption('-f', 'hls')
            .addOption('-hls_time', '4')
            .addOption('-hls_playlist_type', 'vod')
            .addOption('-hls_flags', 'independent_segments')
            .addOption('-hls_segment_filename', path.join(audioDir, 'seg_%03d.ts').replace(/\\/g, '/'))
            .output(path.join(audioDir, 'index.m3u8').replace(/\\/g, '/'))
            .on('end', () => res(null))
            .on('error', (err, stdout, stderr) => rej(new Error(`${err.message}\n\nFFmpeg Output:\n${stderr || 'No stderr output'}`)))
            .run();
        });
        resolve();
      } catch (error) {
        this.logger.warn(`⚠️ [TRANSCODER] Skipping audio track ${index} (${stream.name}) due to error: ${error.message}`);
        resolve();
      }
    });
  }

  private async runSubtitleHls(input: string, outputDir: string, stream: any, index: number): Promise<void> {
    const subSlug = `${stream.name.toLowerCase().replace(/\s+/g, '_')}_${index}`;
    const subDir = path.join(outputDir, `sub_${subSlug}`);
    fs.mkdirSync(subDir, { recursive: true });

    const vttPath = path.join(subDir, 'subtitle.vtt');
    const m3u8Path = path.join(subDir, 'index.m3u8');

    const writeSingleSegmentPlaylist = () => {
      const content = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:86400',
        '#EXT-X-PLAYLIST-TYPE:VOD',
        '#EXTINF:86400.000,',
        'subtitle.vtt',
        '#EXT-X-ENDLIST',
      ].join('\n');
      fs.writeFileSync(m3u8Path, content);
    };

    return new Promise(async (resolve) => {
      try {
        // Single-pass: extract subtitle stream to WebVTT file.
        // Avoids the broken HLS subtitle muxer that silently fails on many FFmpeg builds.
        await new Promise((res, rej) => {
          ffmpeg(input)
            .addOption('-vn')
            .addOption('-an')
            .addOption('-map', `0:${stream.index}`)
            .addOption('-c:s', 'webvtt')
            .output(vttPath)
            .on('end', () => res(null))
            .on('error', (err: any, stdout: any, stderr: any) => {
              this.logger.error(`❌ [SUBTITLE] Extract failed for "${stream.name}": ${err.message}\nSTDERR: ${stderr}`);
              rej(new Error(`${err.message}\n${stderr}`));
            })
            .run();
        });

        const stats = fs.statSync(vttPath);
        this.logger.log(`✅ [SUBTITLE] Extracted "${stream.name}" → ${Math.round(stats.size / 1024)}KB VTT`);
        writeSingleSegmentPlaylist();
        resolve();
      } catch (error) {
        this.logger.warn(`⚠️ [SUBTITLE] Skipping "${stream.name}": ${error.message}`);
        fs.writeFileSync(vttPath, 'WEBVTT\n\n');
        writeSingleSegmentPlaylist();
        resolve();
      }
    });
  }


  private createMasterManifest(outputDir: string, qualities: string[], audioStreams: any[], subtitleStreams: any[] = []): void {
    const generateManifest = (defaultAudioIndex: number, defaultSubIndex: number = 0, filename: string, targetQualities?: string[]) => {
      let content = '#EXTM3U\n#EXT-X-VERSION:4\n\n';

      // 1. Define Subtitle Groups
      subtitleStreams.forEach((s, i) => {
        const isDefault = i === defaultSubIndex;
        // Match the slug generation in runSubtitleHls / sidecar processing
        const subSlug = s.index === -1 ? 
          `${s.name.toLowerCase().replace(/\s+/g, '_')}_sidecar` : 
          `${s.name.toLowerCase().replace(/\s+/g, '_')}_${i}`;
        
        // Map common names to ISO codes for better player detection
        const langCode = s.lang.toLowerCase().startsWith('en') ? 'en' : 
                        s.lang.toLowerCase().startsWith('hi') ? 'hi' : 
                        s.lang.slice(0, 2);

        content += `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="${s.name}",LANGUAGE="${langCode}",DEFAULT=NO,AUTOSELECT=NO,FORCED=NO,URI="sub_${subSlug}/index.m3u8"\n`;
      });

      if (subtitleStreams.length > 0) content += '\n';

      // 2. Define Audio Groups
      audioStreams.forEach((s, i) => {
        const isDefault = i === defaultAudioIndex;
        const audioSlug = s.name.toLowerCase().replace(/\s+/g, '_');
        const langCode = s.lang.toLowerCase().startsWith('en') ? 'en' : 
                        s.lang.toLowerCase().startsWith('hi') ? 'hi' : 
                        s.lang.slice(0, 2);

        content += `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="${s.name}",LANGUAGE="${langCode}",DEFAULT=${isDefault ? 'YES' : 'NO'},AUTOSELECT=YES,URI="audio_${audioSlug}/index.m3u8"\n`;
      });

      content += '\n';

      // 3. Define Video Variants linked to Audio & Subtitle Groups
      // Sort qualities by bitrate descending for best ABR compatibility
      const activeQuals = [...(targetQualities || qualities)].sort((a, b) => {
        const bBitrate = QUALITY_CONFIGS[b as keyof typeof QUALITY_CONFIGS]?.bitrateNum || 0;
        const aBitrate = QUALITY_CONFIGS[a as keyof typeof QUALITY_CONFIGS]?.bitrateNum || 0;
        return bBitrate - aBitrate;
      });

      activeQuals.forEach((q) => {
        const qIdx = qualities.indexOf(q);
        const config = QUALITY_CONFIGS[q as keyof typeof QUALITY_CONFIGS];
        const subGroup = subtitleStreams.length > 0 ? ',SUBTITLES="subs"' : '';
        // Add CODECS for better device compatibility
        content += `#EXT-X-STREAM-INF:BANDWIDTH=${config.bitrateNum},RESOLUTION=${config.width}x${config.height},AUDIO="audio",CODECS="avc1.64001f,mp4a.40.2"${subGroup}\n`;
        content += `stream_${qIdx}/index.m3u8\n`;
      });

      fs.writeFileSync(path.join(outputDir, filename), content);
    };

    // Generate main master manifest
    // Set first subtitle as default if any exist
    generateManifest(0, subtitleStreams.length > 0 ? 0 : -1, 'master.m3u8');

    // Generate language-specific master manifests (Audio focus)
    audioStreams.forEach((s, i) => {
      generateManifest(i, -1, `master_${s.name.toLowerCase().replace(/\s+/g, '_')}.m3u8`);
    });

    // Generate subtitle-specific master manifests (Sub focus)
    subtitleStreams.forEach((s, i) => {
      generateManifest(0, i, `sub_${s.name.toLowerCase().replace(/\s+/g, '_')}.m3u8`);
    });

    // Generate quality-specific master manifests
    qualities.forEach((q) => {
      generateManifest(0, -1, `qmaster_${q}.m3u8`, [q]);
    });
  }

  private async probeSubtitleStreams(path: string): Promise<{ valid: any[], ignoredCount: number }> {
    const LANGUAGE_MAP: Record<string, string> = {
      'eng': 'English', 'en': 'English',
      'hin': 'Hindi', 'hi': 'Hindi',
      'spa': 'Spanish', 'es': 'Spanish',
      'fra': 'French', 'fr': 'French',
      'deu': 'German', 'de': 'German',
      'jpn': 'Japanese', 'ja': 'Japanese',
      'kor': 'Korean', 'ko': 'Korean',
      'tam': 'Tamil', 'ta': 'Tamil',
      'tel': 'Telugu', 'te': 'Telugu',
      'ben': 'Bengali', 'bn': 'Bengali',
      'mar': 'Marathi', 'mr': 'Marathi',
      'kan': 'Kannada', 'kn': 'Kannada',
      'mal': 'Malayalam', 'ml': 'Malayalam',
      'und': 'Original Audio'
    };

    return new Promise((resolve) => {
      ffmpeg.ffprobe(path, (err, metadata) => {
        if (err) resolve({ valid: [], ignoredCount: 0 });
        else {
          // Filter out image-based subtitle codecs that cannot be converted to text WebVTT
          const textSubtitleCodecs = ['subrip', 'webvtt', 'ass', 'ssa', 'mov_text'];
          const validStreams = metadata.streams.filter(s => s.codec_type === 'subtitle' && s.codec_name && textSubtitleCodecs.includes(s.codec_name));
          const ignoredStreams = metadata.streams.filter(s => s.codec_type === 'subtitle' && (!s.codec_name || !textSubtitleCodecs.includes(s.codec_name)));
          
          if (ignoredStreams.length > 0) {
            this.logger.warn(`⚠️ [TRANSCODER] Ignored ${ignoredStreams.length} image-based embedded subtitles (PGS/VobSub).`);
          }

          resolve({
            valid: validStreams.map(s => {
              const lang = (s.tags?.language || 'und') as string;
              return {
                index: s.index,
                lang: lang,
                name: LANGUAGE_MAP[lang] || lang.toUpperCase(),
                codec: s.codec_name
              };
            }),
            ignoredCount: ignoredStreams.length
          });
        }
      });
    });
  }

  private async probeAudioStreams(path: string): Promise<any[]> {
    const LANGUAGE_MAP: Record<string, string> = {
      'eng': 'English', 'en': 'English',
      'hin': 'Hindi', 'hi': 'Hindi',
      'spa': 'Spanish', 'es': 'Spanish',
      'fra': 'French', 'fr': 'French',
      'deu': 'German', 'de': 'German',
      'jpn': 'Japanese', 'ja': 'Japanese',
      'kor': 'Korean', 'ko': 'Korean',
      'tam': 'Tamil', 'ta': 'Tamil',
      'tel': 'Telugu', 'te': 'Telugu',
      'ben': 'Bengali', 'bn': 'Bengali',
      'mar': 'Marathi', 'mr': 'Marathi',
      'kan': 'Kannada', 'kn': 'Kannada',
      'mal': 'Malayalam', 'ml': 'Malayalam',
      'und': 'Original Audio'
    };

    return new Promise((resolve) => {
      ffmpeg.ffprobe(path, (err, metadata) => {
        if (err) resolve([{ index: 0, name: 'Original Audio', lang: 'und' }]);
        else {
          const streams = metadata.streams.filter(s => s.codec_type === 'audio');
          resolve(streams.map(s => {
            const lang = (s.tags?.language || 'und') as string;
            return {
              index: s.index,
              lang: lang,
              name: LANGUAGE_MAP[lang] || lang.toUpperCase()
            };
          }));
        }
      });
    });
  }

  private async uploadHlsStudioToS3(dir: string, prefix: string, id: string, type: 'MEDIA' | 'EPISODE'): Promise<{ url: string, thumbnailUrl: string, languages: Record<string, string>, subtitles: Record<string, string>, vttUrls: Record<string, string>, qualityUrls: Record<string, string> }> {
    let masterUrl = '';
    let thumbnailUrl = '';
    const languageUrls: Record<string, string> = {};
    const subtitleUrls: Record<string, string> = {};
    const vttUrls: Record<string, string> = {};
    const qualityUrls: Record<string, string> = {};
    
    // Recursive upload function
    const uploadDir = async (currentDir: string, currentPrefix: string) => {
      const items = fs.readdirSync(currentDir);
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const fullPath = path.join(currentDir, item);
        const s3Key = `${currentPrefix}/${item}`;
        
        if (fs.statSync(fullPath).isDirectory()) {
          await uploadDir(fullPath, s3Key);
        } else {
          // Log activity for user
          if (item.endsWith('.ts') || item.endsWith('.vtt') || item.endsWith('.m3u8')) {
            const fileName = item.length > 20 ? '...' + item.slice(-17) : item;
            const folderName = currentPrefix.split('/').pop() || type.toLowerCase();
            this.updateStatus(id, type, 'PROCESSING' as any, `Syncing: ${folderName}/${fileName}`, 90 + (i / items.length) * 9);
          }

          let contentType = 'application/octet-stream';
          if (item.endsWith('.m3u8')) contentType = 'application/x-mpegURL';
          else if (item.endsWith('.ts')) contentType = 'video/MP2T';
          else if (item.endsWith('.vtt')) contentType = 'text/vtt';
          else if (item.endsWith('.jpg') || item.endsWith('.jpeg')) contentType = 'image/jpeg';
          else if (item.endsWith('.png')) contentType = 'image/png';

          const url = await this.s3Service.uploadFile(fullPath, s3Key, contentType);
          
          if (item === 'master.m3u8') {
            masterUrl = url;
          } else if (item === 'thumbnail.jpg') {
            thumbnailUrl = url;
          } else if (item === 'index.m3u8' && currentPrefix.includes('/audio_')) {
            const parts = currentPrefix.split('/');
            const audioFolder = parts[parts.length - 1];
            const audioSlug = audioFolder.replace('audio_', '');
            const langName = audioSlug
               .split('_').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
            languageUrls[langName] = url;
          } else if (item === 'index.m3u8' && currentPrefix.includes('/sub_')) {
            const parts = currentPrefix.split('/');
            const subFolder = parts[parts.length - 1];
            const subSlug = subFolder.replace('sub_', '');
            const baseSlug = subSlug.replace(/_\d+$/, '').replace('_sidecar', '');
            const subName = baseSlug
              .split('_').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
            subtitleUrls[subName] = url;
          } else if (item.endsWith('.vtt')) {
            const parentDir = currentPrefix.split('/').pop();
            if (parentDir?.startsWith('sub_')) {
              const langSlug = parentDir.replace('sub_', '');
              const langName = langSlug.split('_').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
              vttUrls[langName] = url;
            }
          } else if (item.startsWith('qmaster_') && item.endsWith('.m3u8')) {
            const qName = item.replace('qmaster_', '').replace('.m3u8', '');
            qualityUrls[qName] = url;
          }
        }
      }
    };

    await uploadDir(dir, prefix);
    return { url: masterUrl, thumbnailUrl, languages: languageUrls, subtitles: subtitleUrls, vttUrls, qualityUrls };
  }

  private async updateStatus(id: string, type: 'MEDIA' | 'EPISODE', status: any, log: string, progress: number = 0) {
    const timestamp = new Date().toISOString().split('T')[1].substring(0, 8);
    const formattedLog = `[${timestamp}] ${log}`;
    
    let currentLog = '';
    if (type === 'MEDIA') {
      const current = await this.prisma.media.findUnique({ where: { id }, select: { processingLog: true } });
      currentLog = current?.processingLog || '';
    } else {
      const current = await this.prisma.episode.findUnique({ where: { id }, select: { processingLog: true } });
      currentLog = current?.processingLog || '';
    }
    let newLog = formattedLog;
    if (currentLog) {
      const lines = currentLog.split('\n');
      const lastLine = lines[lines.length - 1];
      
      // Intelligent log appending: if both last line and new log are progress updates for the same task, overwrite the last line to prevent spam
      if (log.includes('%') && lastLine.includes('%') && log.split('...')[0] === lastLine.substring(11).split('...')[0]) {
        lines[lines.length - 1] = formattedLog;
        newLog = lines.join('\n');
      } else if (log.includes('Syncing:') && lastLine.includes('Syncing:')) {
        lines[lines.length - 1] = formattedLog;
        newLog = lines.join('\n');
      } else {
        // Keep last 500 lines to prevent memory issues
        if (lines.length > 500) lines.shift();
        newLog = `${lines.join('\n')}\n${formattedLog}`;
      }
    }

    try {
      if (type === 'MEDIA') {
        await this.prisma.media.update({
          where: { id },
          data: { processingStatus: status, processingLog: newLog, processingProgress: progress }
        });
      } else {
        const episode = await this.prisma.episode.update({
          where: { id },
          data: { processingStatus: status, processingLog: newLog, processingProgress: progress }
        });

        // Update parent media progress
        const allEpisodes = await this.prisma.episode.findMany({
          where: { mediaId: episode.mediaId },
          select: { processingProgress: true }
        });

        const avgProgress = allEpisodes.reduce((acc, curr) => acc + (curr.processingProgress || 0), 0) / allEpisodes.length;

        await this.prisma.media.update({
          where: { id: episode.mediaId },
          data: { 
            processingStatus: status === 'FAILED' ? 'FAILED' : 'PROCESSING',
            processingProgress: Math.round(avgProgress),
            processingLog: status === 'FAILED' 
              ? `Production Critical Failure: Episode ${episode.episodeNumber} failed - ${log}` 
              : `Optimizing Episodic Content: ${log} (Ep ${episode.episodeNumber})`
          }
        });
      }
    } catch (e: any) {
      if (e.code === 'P2025') {
        throw new Error('JobCancelledError');
      }
    }
  }
}
