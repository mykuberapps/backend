import { Processor, WorkerHost, OnWorkerEvent } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { Logger } from '@nestjs/common';
import { TranscodingService } from './transcoding.service';
import { PrismaService } from '../prisma.service';

@Processor('transcoding-queue', {
  concurrency: 2 // Max 2 parallel FFmpeg jobs
})
export class TranscodingProcessor extends WorkerHost {
  private readonly logger = new Logger(TranscodingProcessor.name);

  constructor(
    private readonly transcodingService: TranscodingService,
    private readonly prisma: PrismaService,
  ) {
    super();
  }

  async process(job: Job<any, any, string>): Promise<any> {
    const { jobId } = job.data;

    if (!jobId) {
      this.logger.error(`❌ [BULLMQ] Job ${job.id} has no jobId in payload. Dropping.`);
      throw new Error('Missing jobId in job payload');
    }

    this.logger.log(`📥 [BULLMQ] Processing job ${job.id} (DB ID: ${jobId})`);

    const dbJob = await (this.prisma as any).transcodingJob.findUnique({
      where: { id: jobId }
    });

    if (!dbJob) {
      this.logger.warn(`⚠️ [BULLMQ] Job ${jobId} not found in database. It may have been cancelled. Dropping.`);
      // Do NOT throw — this is an expected case when a job was cancelled mid-queue.
      return { skipped: true, reason: 'DB job not found' };
    }

    if (dbJob.status === 'READY' || dbJob.status === 'FAILED') {
      this.logger.warn(`⚠️ [BULLMQ] Job ${jobId} is already in terminal state: ${dbJob.status}. Skipping.`);
      return { skipped: true, reason: `Already in terminal state: ${dbJob.status}` };
    }

    // Mark DB job as PROCESSING
    await (this.prisma as any).transcodingJob.update({
      where: { id: jobId },
      data: { status: 'PROCESSING' }
    }).catch(() => {}); // Best-effort

    // Execute — let errors propagate to BullMQ so it marks the job as failed in Redis
    await this.transcodingService.executeJob(dbJob);

    return { success: true, jobId };
  }

  @OnWorkerEvent('active')
  onActive(job: Job) {
    this.logger.log(`🚀 [BULLMQ] Job ${job.id} is now ACTIVE.`);
  }

  @OnWorkerEvent('completed')
  onCompleted(job: Job) {
    this.logger.log(`✅ [BULLMQ] Job ${job.id} completed successfully.`);
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job, err: Error) {
    this.logger.error(`❌ [BULLMQ] Job ${job.id} FAILED in Redis: ${err.message}`);
  }

  @OnWorkerEvent('stalled')
  onStalled(jobId: string) {
    this.logger.warn(`⚠️ [BULLMQ] Job ${jobId} stalled — worker may have crashed. It will be requeued.`);
  }
}
