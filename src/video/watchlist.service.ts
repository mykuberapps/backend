import { Injectable, BadRequestException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma.service';

@Injectable()
export class WatchlistService {
  constructor(private prisma: PrismaService) {}

  async create(userId: string, title: string, description?: string) {
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      throw new BadRequestException('Title cannot be empty');
    }

    // Check if list already exists for user (case insensitive title matching)
    const existing = await this.prisma.watchlist.findFirst({
      where: {
        userId,
        title: {
          equals: trimmedTitle,
          mode: 'insensitive',
        },
      },
    });

    if (existing) {
      throw new BadRequestException(`Watchlist with title "${trimmedTitle}" already exists`);
    }

    return this.prisma.watchlist.create({
      data: {
        userId,
        title: trimmedTitle,
        description,
      },
    });
  }

  async findAll(userId: string) {
    return this.prisma.watchlist.findMany({
      where: { userId },
      include: {
        _count: {
          select: {
            items: {
              where: {
                media: { isActive: true },
              },
            },
          },
        },
        items: {
          where: {
            media: { isActive: true },
          },
          include: {
            media: true,
          },
          orderBy: { order: 'asc' },
          take: 4, // Preview images
        },
      },
      orderBy: { updatedAt: 'desc' },
    });
  }

  async findOne(id: string) {
    const list = await this.prisma.watchlist.findUnique({
      where: { id },
      include: {
        items: {
          where: {
            media: { isActive: true },
          },
          include: {
            media: true,
          },
          orderBy: { order: 'asc' },
        },
      },
    });

    if (!list) {
      throw new NotFoundException('Watchlist not found');
    }

    return list;
  }

  async update(id: string, title?: string, description?: string) {
    const watchlist = await this.prisma.watchlist.findUnique({ where: { id } });
    if (!watchlist) throw new NotFoundException('Watchlist not found');

    if (watchlist.title === 'Watch Later' && title !== undefined && title.trim() !== 'Watch Later') {
      throw new BadRequestException('Cannot rename default Watch Later list');
    }

    const data: { title?: string; description?: string } = { description };

    if (title !== undefined) {
      const trimmedTitle = title.trim();
      if (!trimmedTitle) {
        throw new BadRequestException('Title cannot be empty');
      }

      // Check if another watchlist of the user has this title
      const existing = await this.prisma.watchlist.findFirst({
        where: {
          userId: watchlist.userId,
          id: { not: id },
          title: {
            equals: trimmedTitle,
            mode: 'insensitive',
          },
        },
      });

      if (existing) {
        throw new BadRequestException(`Watchlist with title "${trimmedTitle}" already exists`);
      }

      data.title = trimmedTitle;
    }

    return this.prisma.watchlist.update({
      where: { id },
      data,
    });
  }

  async delete(id: string) {
    const watchlist = await this.prisma.watchlist.findUnique({ where: { id } });
    if (!watchlist) throw new NotFoundException('Watchlist not found');

    if (watchlist.title === 'Watch Later') {
      throw new BadRequestException('Cannot delete default Watch Later list');
    }

    return this.prisma.watchlist.delete({
      where: { id },
    });
  }

  async addItem(watchlistId: string, mediaId: string) {
    // Check if already in list
    const existing = await this.prisma.watchlistItem.findUnique({
      where: {
        watchlistId_mediaId: { watchlistId, mediaId },
      },
    });

    if (existing) return existing;

    // Get current max order
    const maxOrder = await this.prisma.watchlistItem.aggregate({
      where: { watchlistId },
      _max: { order: true },
    });

    try {
      return await this.prisma.watchlistItem.create({
        data: {
          watchlistId,
          mediaId,
          order: (maxOrder._max.order || 0) + 1,
        },
      });
    } catch (error: any) {
      // Catch concurrent unique constraint violation (P2002)
      if (error.code === 'P2002') {
        return this.prisma.watchlistItem.findUnique({
          where: {
            watchlistId_mediaId: { watchlistId, mediaId },
          },
        });
      }
      throw error;
    }
  }

  async removeItem(watchlistId: string, mediaId: string) {
    try {
      return await this.prisma.watchlistItem.delete({
        where: {
          watchlistId_mediaId: { watchlistId, mediaId },
        },
      });
    } catch (error: any) {
      // Make idempotent: if record not found (P2025), return gracefully
      if (error.code === 'P2025') {
        return { message: 'Item already removed' };
      }
      throw error;
    }
  }

  async removeItems(watchlistId: string, mediaIds: string[]) {
    return this.prisma.watchlistItem.deleteMany({
      where: {
        watchlistId,
        mediaId: { in: mediaIds },
      },
    });
  }

  async reorderItems(watchlistId: string, ids: string[]) {
    const watchlist = await this.prisma.watchlist.findUnique({ 
      where: { id: watchlistId },
      include: { items: true }
    });
    if (!watchlist) throw new NotFoundException('Watchlist not found');

    const updates = ids.map((id, index) => {
      const match = watchlist.items.find(i => i.mediaId === id || i.id === id);
      const mediaId = match ? match.mediaId : id;
      return this.prisma.watchlistItem.update({
        where: {
          watchlistId_mediaId: { watchlistId, mediaId },
        },
        data: {
          order: index,
        },
      });
    });

    return this.prisma.$transaction(updates);
  }

  async checkInList(userId: string, mediaId: string) {
    const list = await this.prisma.watchlist.findFirst({
      where: {
        userId,
        items: {
          some: { 
            mediaId,
            media: { isActive: true },
          },
        },
      },
    });
    return !!list;
  }
}

