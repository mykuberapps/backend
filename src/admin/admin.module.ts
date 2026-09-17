import { Module } from '@nestjs/common';
import { AdminController } from './admin.controller';
import { ReferralController } from './referral.controller';
import { ReferralService } from './referral.service';
import { PrismaService } from '../prisma.service';
import { MediaUploadController } from '../media/media-upload.controller';
import { SentryController } from './sentry.controller';
import { SentryService } from './sentry.service';
import { AuditController } from './audit.controller';
import { AuditService } from './audit.service';

@Module({
  controllers: [AdminController, ReferralController, MediaUploadController, SentryController, AuditController],
  providers: [PrismaService, ReferralService, SentryService, AuditService],
  exports: [SentryService, AuditService],
})
export class AdminModule {}
