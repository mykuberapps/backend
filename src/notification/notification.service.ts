import { CreateBroadcastDto } from './dto/create-broadcast.dto';
import { Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../prisma.service';



@Injectable()
export class NotificationService {
  private readonly logger = new Logger(NotificationService.name);

  constructor(private readonly prisma: PrismaService) {}

  // ---------------------------------------------------------------------------
  // 1. BROADCAST ENGINE (All or Selected Users)
  // ---------------------------------------------------------------------------
  async broadcast(dto: CreateBroadcastDto) {
    if (!dto.title?.trim() || !dto.message?.trim()) {
      throw new BadRequestException('Notification title and message are required.');
    }

    const targetType = dto.targetType || 'ALL';
    let recipientIds: string[] = [];

    if (targetType === 'ALL') {
      const allUsers = await this.prisma.user.findMany({
        where: { isBanned: false },
        select: { id: true },
      });
      recipientIds = allUsers.map((u) => u.id);
    } else {
      if (!dto.targetUserIds || !Array.isArray(dto.targetUserIds) || dto.targetUserIds.length === 0) {
        throw new BadRequestException('Selected target type requires at least one targetUserIds recipient.');
      }
      // Deduplicate and filter existing valid users
      const existingUsers = await this.prisma.user.findMany({
        where: { id: { in: dto.targetUserIds } },
        select: { id: true },
      });
      recipientIds = existingUsers.map((u) => u.id);
    }

    // Create the master Broadcast record
    const broadcast = await this.prisma.notification.create({
      data: {
        title: dto.title.trim(),
        message: dto.message.trim(),
        type: dto.type || 'SYSTEM',
        imageUrl: dto.imageUrl?.trim() || null,
        actionUrl: dto.actionUrl?.trim() || null,
        targetType,
        targetUserIds: recipientIds,
        sentBy: dto.sentBy || 'ADMIN',
        totalSent: recipientIds.length,
        totalRead: 0,
      },
    });

    // Populate user inboxes in batches of 500 for optimal Postgres performance
    if (recipientIds.length > 0) {
      const BATCH_SIZE = 500;
      for (let i = 0; i < recipientIds.length; i += BATCH_SIZE) {
        const batch = recipientIds.slice(i, i + BATCH_SIZE);
        await this.prisma.userNotification.createMany({
          data: batch.map((userId) => ({
            userId,
            notificationId: broadcast.id,
            isRead: false,
          })),
          skipDuplicates: true,
        });
      }
    }

    // Asynchronously dispatch Expo Push Notifications
    this.sendPushNotifications(broadcast, recipientIds).catch((err) => {
      this.logger.error(`Failed to dispatch push notifications: ${err.message}`, err.stack);
    });

    return {
      success: true,
      message: `Broadcast sent successfully to ${recipientIds.length} recipient(s).`,
      broadcast,
    };
  }

  // ---------------------------------------------------------------------------
  // 2. EXPO PUSH DISPATCHER (Background non-blocking)
  // ---------------------------------------------------------------------------
  private async sendPushNotifications(broadcast: any, recipientIds: string[]) {
    try {
      const tokensWhere = broadcast.targetType === 'ALL'
        ? undefined
        : { userId: { in: recipientIds } };

      const pushTokens = await this.prisma.pushToken.findMany({
        where: tokensWhere,
        select: { token: true },
      });

      if (pushTokens.length === 0) {
        return;
      }

      // Filter valid Expo push tokens
      const validTokens = pushTokens
        .map((t) => t.token)
        .filter((t) => t && (t.startsWith('ExponentPushToken[') || t.startsWith('ExpoPushToken[')));

      if (validTokens.length === 0) {
        return;
      }

      const messages = validTokens.map((token) => ({
        to: token,
        sound: 'default',
        title: broadcast.title,
        body: broadcast.message,
        data: {
          notificationId: broadcast.id,
          type: broadcast.type,
          actionUrl: broadcast.actionUrl,
          imageUrl: broadcast.imageUrl,
        },
      }));

      // Expo accepts up to 100 messages per chunk
      const CHUNK_SIZE = 100;
      for (let i = 0; i < messages.length; i += CHUNK_SIZE) {
        const chunk = messages.slice(i, i + CHUNK_SIZE);
        await fetch('https://exp.host/--/api/v2/push/send', {
          method: 'POST',
          headers: {
            'Accept': 'application/json',
            'Accept-encoding': 'gzip, deflate',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(chunk),
        });
      }
      this.logger.log(`Dispatched ${validTokens.length} push notifications for broadcast ${broadcast.id}`);
    } catch (error: any) {
      this.logger.warn(`Expo push dispatch warning: ${error.message}`);
    }
  }

  // ---------------------------------------------------------------------------
  // 3. USER INBOX MANAGEMENT
  // ---------------------------------------------------------------------------
  async getUserNotifications(
    userId: string,
    filter?: { type?: string; unreadOnly?: boolean; page?: number; limit?: number },
  ) {
    const page = Math.max(1, Number(filter?.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(filter?.limit) || 20));
    const skip = (page - 1) * limit;

    const where: any = {
      userId,
      isDismissed: false,
    };

    if (filter?.unreadOnly) {
      where.isRead = false;
    }

    if (filter?.type && filter.type !== 'ALL') {
      where.notification = {
        type: filter.type,
      };
    }

    const [total, unreadCount, items] = await Promise.all([
      this.prisma.userNotification.count({ where }),
      this.prisma.userNotification.count({
        where: { userId, isRead: false, isDismissed: false },
      }),
      this.prisma.userNotification.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          notification: true,
        },
      }),
    ]);

    const formatted = items.map((item) => ({
      id: item.notificationId,
      userNotifId: item.id,
      title: item.notification.title,
      message: item.notification.message,
      type: item.notification.type,
      imageUrl: item.notification.imageUrl,
      actionUrl: item.notification.actionUrl,
      isRead: item.isRead,
      readAt: item.readAt,
      createdAt: item.createdAt,
    }));

    return {
      success: true,
      data: formatted,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
      unreadCount,
    };
  }

  async getUnreadCount(userId: string) {
    const count = await this.prisma.userNotification.count({
      where: { userId, isRead: false, isDismissed: false },
    });
    return { success: true, unreadCount: count };
  }

  async markAsRead(userId: string, notificationId: string) {
    const userNotif = await this.prisma.userNotification.findUnique({
      where: {
        userId_notificationId: {
          userId,
          notificationId,
        },
      },
    });

    if (!userNotif) {
      throw new NotFoundException('Notification not found in user inbox.');
    }

    if (!userNotif.isRead) {
      await this.prisma.$transaction([
        this.prisma.userNotification.update({
          where: { id: userNotif.id },
          data: { isRead: true, readAt: new Date() },
        }),
        this.prisma.notification.update({
          where: { id: notificationId },
          data: { totalRead: { increment: 1 } },
        }),
      ]);
    }

    return { success: true, message: 'Notification marked as read.' };
  }

  async markAllAsRead(userId: string) {
    const unread = await this.prisma.userNotification.findMany({
      where: { userId, isRead: false, isDismissed: false },
      select: { id: true, notificationId: true },
    });

    if (unread.length === 0) {
      return { success: true, updatedCount: 0 };
    }

    const unreadIds = unread.map((u) => u.id);
    const notifIds = unread.map((u) => u.notificationId);

    await this.prisma.$transaction([
      this.prisma.userNotification.updateMany({
        where: { id: { in: unreadIds } },
        data: { isRead: true, readAt: new Date() },
      }),
      this.prisma.notification.updateMany({
        where: { id: { in: notifIds } },
        data: { totalRead: { increment: 1 } },
      }),
    ]);

    return { success: true, updatedCount: unread.length };
  }

  async dismissNotification(userId: string, notificationId: string) {
    await this.prisma.userNotification.updateMany({
      where: { userId, notificationId },
      data: { isDismissed: true },
    });
    return { success: true, message: 'Notification dismissed.' };
  }

  // ---------------------------------------------------------------------------
  // 4. DEVICE TOKEN REGISTRATION
  // ---------------------------------------------------------------------------
  async registerPushToken(
    userId: string | null,
    token: string,
    platform = 'android',
    deviceInfo?: string,
  ) {
    if (!token?.trim()) {
      throw new BadRequestException('Push token is required.');
    }

    const record = await this.prisma.pushToken.upsert({
      where: { token: token.trim() },
      update: {
        userId: userId || undefined,
        platform,
        deviceInfo,
        updatedAt: new Date(),
      },
      create: {
        token: token.trim(),
        userId: userId || null,
        platform,
        deviceInfo,
      },
    });

    return { success: true, token: record.token };
  }

  // ---------------------------------------------------------------------------
  // 5. ADMIN AUDIT & MANAGEMENT
  // ---------------------------------------------------------------------------
  async getAdminBroadcasts(page = 1, limit = 20) {
    const skip = (page - 1) * limit;
    const [total, items] = await Promise.all([
      this.prisma.notification.count(),
      this.prisma.notification.findMany({
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    // Aggregate statistics
    const statsAgg = await this.prisma.notification.aggregate({
      _sum: {
        totalSent: true,
        totalRead: true,
      },
      _count: {
        id: true,
      },
    });

    const totalBroadcasts = statsAgg._count.id || 0;
    const totalSent = statsAgg._sum.totalSent || 0;
    const totalRead = statsAgg._sum.totalRead || 0;
    const overallOpenRate = totalSent > 0 ? ((totalRead / totalSent) * 100).toFixed(1) : '0.0';

    return {
      success: true,
      data: items,
      stats: {
        totalBroadcasts,
        totalSent,
        totalRead,
        overallOpenRate,
      },
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async deleteAdminBroadcast(id: string) {
    await this.prisma.notification.delete({
      where: { id },
    });
    return { success: true, message: 'Broadcast deleted successfully.' };
  }

  async getUsersForSelection(search?: string, page = 1, limit = 50) {
    const skip = (page - 1) * limit;
    const where: any = { isBanned: false };

    if (search && search.trim()) {
      const q = search.trim();
      where.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { phone: { contains: q, mode: 'insensitive' } },
        { email: { contains: q, mode: 'insensitive' } },
      ];
    }

    const [total, users] = await Promise.all([
      this.prisma.user.count({ where }),
      this.prisma.user.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          name: true,
          phone: true,
          email: true,
          createdAt: true,
          totalWatchTime: true,
        },
      }),
    ]);

    return {
      success: true,
      users,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }
}
