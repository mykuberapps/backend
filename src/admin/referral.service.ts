import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { ReferralEventType } from '@prisma/client';

@Injectable()
export class ReferralService {
  private readonly logger = new Logger(ReferralService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Main entry point for tracking user actions (Signup, Watch, etc.)
   */
  async trackEvent(userId: string, eventType: ReferralEventType, referenceId?: string) {
    this.logger.debug(`⚡ [EVENT_TRACK] User: ${userId}, Event: ${eventType}`);

    // 1. Deduplication: skip if this event type already logged for this user
    const existingActivity = await this.prisma.referralActivity.findFirst({
      where: { userId, type: eventType }
    });

    if (existingActivity) {
      this.logger.debug(`⏭️ [DEDUP] Event ${eventType} already tracked for user ${userId}. Skipping.`);
      return;
    }

    // 2. Log the activity for auditing
    await this.prisma.referralActivity.create({
      data: { userId, type: eventType, referenceId }
    });

    // 3. Find the referral record where this user is the referee
    const referral = await this.prisma.referral.findUnique({
      where: { refereeId: userId },
      include: {
        referrer: { include: { wallet: true } },
        referee: { include: { wallet: true } }
      }
    });

    if (!referral) {
      this.logger.debug(`ℹ️ [TRACK_SKIP] No referral attribution for user: ${userId}`);
      return;
    }

    // 4. Process lifecycle transition in a transaction
    try {
      await this.prisma.$transaction(async (tx) => {
        await this.evaluateReferral(referral.id, eventType, referenceId, tx);
      });
    } catch (err) {
      this.logger.error(`❌ [TRACK_ERROR] Failed processing event ${eventType} for user ${userId}`, err);
    }
  }

  /**
   * Evaluates if a referral should move to QUALIFIED or REWARDED status
   */
  async evaluateReferral(referralId: string, eventType: ReferralEventType, referenceId: string | undefined, tx: any) {
    this.logger.debug(`🧪 [EVALUATE] Referral: ${referralId}, Event: ${eventType}`);

    const referral = await tx.referral.findUnique({
      where: { id: referralId },
      include: {
        referrer: { include: { wallet: true } },
        referee: { include: { wallet: true } }
      }
    });

    if (!referral) return;
    if (referral.status === 'REWARDED' || referral.status === 'REJECTED') {
      this.logger.debug(`⏭️ [EVAL_SKIP] Referral ${referralId} already in terminal state: ${referral.status}`);
      return;
    }

    // Fraud Lock: Prevent automatic rewards for suspicious accounts
    if (referral.isSuspicious) {
      this.logger.warn(
        `🛑 [FRAUD_PREVENTION] Automatic reward blocked for suspicious referral: ${referral.id} (${referral.suspicionReason})`
      );
      return;
    }

    // 1. Check Referral Settings for the trigger event
    const settings = await tx.referralSettings.findFirst({
      where: { isActive: true }
    });

    if (!settings) {
      this.logger.warn(`⚠️ [SETTINGS_MISS] No active referral settings found.`);
      return;
    }

    // 2. Enforce maxPerUser cap on referrer
    if (settings.maxPerUser != null) {
      const referrerCount = await tx.referral.count({
        where: {
          referrerId: referral.referrerId,
          status: { in: ['QUALIFIED', 'REWARDED'] }
        }
      });
      if (referrerCount >= settings.maxPerUser) {
        this.logger.warn(
          `🚫 [MAX_PER_USER] Referrer ${referral.referrerId} hit cap of ${settings.maxPerUser}. Rejecting referral ${referralId}.`
        );
        await tx.referral.update({
          where: { id: referralId },
          data: { status: 'REJECTED', suspicionReason: `Referrer exceeded maxPerUser cap of ${settings.maxPerUser}` }
        });
        return;
      }
    }

    // 3. If the current event matches the trigger event -> Move to QUALIFIED and issue rewards
    if (eventType === settings.triggerEvent) {
      this.logger.log(`✅ [QUALIFIED] Referral ${referralId} reached trigger event: ${eventType}`);

      await tx.referral.update({
        where: { id: referralId },
        data: {
          status: 'QUALIFIED',
          qualifiedAt: new Date(),
          referenceId: referenceId
        }
      });

      // Issue rewards immediately after qualification
      await this.issueRewards(referralId, settings, tx);
    }
  }

  /**
   * Issues rewards to both parties and logs the transaction.
   * Includes idempotency guard to prevent double-payout.
   */
  async issueRewards(referralId: string, settings: any, tx: any) {
    // --- IDEMPOTENCY GUARD ---
    // If a ReferralRewardLog already exists for this referral, abort.
    const existingLog = await tx.referralRewardLog.findFirst({
      where: { referralId }
    });
    if (existingLog) {
      this.logger.warn(`⚠️ [IDEMPOTENCY] Reward already issued for referral ${referralId}. Aborting duplicate payout.`);
      return;
    }

    const referral = await tx.referral.findUnique({
      where: { id: referralId },
      include: {
        referrer: { include: { wallet: true } },
        referee: { include: { wallet: true } }
      }
    });

    if (!referral) {
      this.logger.error(`❌ [REWARD_ERROR] Referral ${referralId} not found during issueRewards.`);
      return;
    }

    if (!referral.referrer?.wallet || !referral.referee?.wallet) {
      this.logger.error(`❌ [REWARD_ERROR] Wallet missing for referral ${referralId}. Referrer: ${referral.referrerId}, Referee: ${referral.refereeId}`);
      return;
    }

    const referrerReward = settings.referrerReward;
    const refereeReward = settings.refereeReward;

    this.logger.log(`💰 [REWARDING] Referrer: +${referrerReward} coins, Referee: +${refereeReward} coins`);

    // A) Reward Referrer
    if (referrerReward > 0) {
      const updatedReferrerWallet = await tx.wallet.update({
        where: { userId: referral.referrerId },
        data: { balance: { increment: referrerReward } }
      });

      // FIX: Use correct Prisma model name `transaction` (not `walletTransaction`)
      await tx.transaction.create({
        data: {
          walletId: referral.referrer.wallet.id,
          userId: referral.referrerId,
          type: 'REFERRAL',
          status: 'SUCCESS',
          amount: referrerReward,
          balanceAfter: updatedReferrerWallet.balance,
          referenceId: referral.id,
          metadata: {
            reason: 'referral_referrer_reward',
            refereeId: referral.refereeId,
            refereeName: referral.referee?.name
          }
        }
      });
    }

    // B) Reward Referee
    if (refereeReward > 0) {
      const updatedRefereeWallet = await tx.wallet.update({
        where: { userId: referral.refereeId },
        data: { balance: { increment: refereeReward } }
      });

      // FIX: Use correct Prisma model name `transaction` (not `walletTransaction`)
      await tx.transaction.create({
        data: {
          walletId: referral.referee.wallet.id,
          userId: referral.refereeId,
          type: 'REFERRAL',
          status: 'SUCCESS',
          amount: refereeReward,
          balanceAfter: updatedRefereeWallet.balance,
          referenceId: referral.id,
          metadata: {
            reason: 'referral_referee_welcome_bonus',
            codeUsed: referral.codeUsed,
            referrerId: referral.referrerId
          }
        }
      });
    }

    // C) Log the reward distribution (immutable audit record)
    await tx.referralRewardLog.create({
      data: {
        referralId: referral.id,
        referrerId: referral.referrerId,
        refereeId: referral.refereeId,
        referrerReward,
        refereeReward,
        referenceId: referral.referenceId
      }
    });

    // D) Mark Lifecycle as REWARDED
    await tx.referral.update({
      where: { id: referralId },
      data: {
        status: 'REWARDED',
        rewardedAt: new Date(),
        referrerReward,
        refereeReward
      }
    });

    this.logger.log(`🎉 [SUCCESS] Referral ${referralId} fully rewarded. Referrer: +${referrerReward}, Referee: +${refereeReward}`);
  }
}
