import { Module } from '@nestjs/common';
import { MediaService } from './media.service';
import { TranscodingService } from './transcoding.service';
import { MediaController, MediaAdminController, WatchController } from './media.controller';
import { WatchlistController } from './watchlist.controller';
import { WatchlistService } from './watchlist.service';
import { ReferralService } from '../admin/referral.service';
import { BullModule } from '@nestjs/bullmq';
import { TranscodingProcessor } from './transcoding.processor';
import { BullBoardModule } from '@bull-board/nestjs';
import { BullMQAdapter } from '@bull-board/api/bullMQAdapter';
import { AdminModule } from '../admin/admin.module';

@Module({
  imports: [
    BullModule.registerQueue({
      name: 'transcoding-queue',
    }),
    BullBoardModule.forFeature({
      name: 'transcoding-queue',
      adapter: BullMQAdapter,
    }),
    AdminModule,
  ],
  controllers: [
    MediaController, 
    MediaAdminController, 
    WatchController,
    WatchlistController
  ],
  providers: [
    MediaService,
    TranscodingService,
    ...(process.env.RUN_MODE === 'worker' ? [TranscodingProcessor] : []),
    WatchlistService,
    ReferralService,
  ],
  exports: [MediaService, TranscodingService, WatchlistService]
})
export class VideoModule {}
