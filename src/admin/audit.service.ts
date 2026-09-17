import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma.service';

@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(private readonly prisma: PrismaService) {}

  async createLog(
    project: string,
    userId: string | null,
    userEmail: string | null,
    userRole: string,
    action: string,
    details: string | null,
    ipAddress: string | null,
    userAgent: string | null,
  ) {
    try {
      return await this.prisma.systemLog.create({
        data: {
          project,
          userId,
          userEmail,
          userRole,
          action,
          details,
          ipAddress,
          userAgent,
        },
      });
    } catch (e: any) {
      this.logger.error(`Failed to write SystemLog: ${e.message}`, e.stack);
    }
  }

  async getLogs(query: {
    project?: string;
    userRole?: string;
    action?: string;
    search?: string;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, Number(query.page || 1));
    const limit = Math.max(1, Math.min(250, Number(query.limit || 50)));
    const skip = (page - 1) * limit;

    const where: any = {};

    if (query.project) {
      where.project = query.project;
    }
    if (query.userRole) {
      where.userRole = query.userRole;
    }
    if (query.action) {
      where.action = query.action;
    }
    if (query.search) {
      where.OR = [
        { userEmail: { contains: query.search, mode: 'insensitive' } },
        { userId: { contains: query.search, mode: 'insensitive' } },
        { action: { contains: query.search, mode: 'insensitive' } },
        { details: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const [total, data] = await Promise.all([
      this.prisma.systemLog.count({ where }),
      this.prisma.systemLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
    ]);

    return {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      data,
    };
  }
}
