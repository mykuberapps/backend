import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma.service';

@Injectable()
export class SentryService {
  constructor(private readonly prisma: PrismaService) {}

  async reportError(
    project: string,
    title: string,
    culprit: string,
    stack?: string,
    level: string = 'error',
  ) {
    const sanitizedProject = project || 'backend';
    const sanitizedLevel = level || 'error';
    const sanitizedTitle = title || 'Unknown Error';
    const sanitizedCulprit = culprit || 'Unknown source';

    // Try to find an existing unresolved error with the same project, title, and culprit
    const existing = await this.prisma.systemError.findFirst({
      where: {
        project: sanitizedProject,
        title: sanitizedTitle,
        culprit: sanitizedCulprit,
        status: 'unresolved',
      },
    });

    if (existing) {
      return this.prisma.systemError.update({
        where: { id: existing.id },
        data: {
          count: { increment: 1 },
          lastSeen: new Date(),
          stack: stack || existing.stack,
        },
      });
    }

    // Otherwise, create a new record
    return this.prisma.systemError.create({
      data: {
        project: sanitizedProject,
        title: sanitizedTitle,
        culprit: sanitizedCulprit,
        stack,
        level: sanitizedLevel,
        count: 1,
        users: 1,
        status: 'unresolved',
        lastSeen: new Date(),
        createdAt: new Date(),
      },
    });
  }

  async getErrors(status?: string) {
    const where: any = {};
    if (status && status !== 'all') {
      where.status = status;
    } else if (!status) {
      where.status = 'unresolved';
    }

    return this.prisma.systemError.findMany({
      where,
      orderBy: {
        lastSeen: 'desc',
      },
      take: 200,
    });
  }

  async updateStatus(id: string, status: string) {
    return this.prisma.systemError.update({
      where: { id },
      data: { status },
    });
  }

  async bulkUpdateStatus(ids: string[], status: string) {
    if (!ids || ids.length === 0) return { count: 0 };
    return this.prisma.systemError.updateMany({
      where: { id: { in: ids } },
      data: { status },
    });
  }

  async clearResolved() {
    return this.prisma.systemError.deleteMany({
      where: { status: { in: ['resolved', 'ignored'] } },
    });
  }
}
