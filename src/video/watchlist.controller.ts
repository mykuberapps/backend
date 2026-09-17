import { Controller, Get, Post, Put, Delete, Body, Param, Query } from '@nestjs/common';
import { WatchlistService } from './watchlist.service';

@Controller('watchlists')
export class WatchlistController {
  constructor(private readonly watchlistService: WatchlistService) {}

  @Post()
  async create(@Body() body: { userId: string; title: string; description?: string }) {
    const list = await this.watchlistService.create(body.userId, body.title, body.description);
    return { success: true, data: list };
  }

  @Get()
  async findAll(@Query('userId') userId: string) {
    const lists = await this.watchlistService.findAll(userId);
    return { success: true, data: lists };
  }

  @Get(':id')
  async findOne(@Param('id') id: string) {
    const list = await this.watchlistService.findOne(id);
    return { success: true, data: list };
  }

  @Put(':id')
  async update(@Param('id') id: string, @Body() body: { title?: string; description?: string }) {
    const list = await this.watchlistService.update(id, body.title, body.description);
    return { success: true, data: list };
  }

  @Delete(':id')
  async delete(@Param('id') id: string) {
    await this.watchlistService.delete(id);
    return { success: true, message: 'Watchlist deleted' };
  }

  @Post(':id/items')
  async addItem(@Param('id') id: string, @Body() body: { mediaId: string }) {
    const item = await this.watchlistService.addItem(id, body.mediaId);
    return { success: true, data: item };
  }

  @Delete(':id/items')
  async removeItems(@Param('id') id: string, @Body() body: { mediaIds: string[] }) {
    await this.watchlistService.removeItems(id, body.mediaIds);
    return { success: true, message: 'Items removed from watchlist' };
  }

  @Delete(':id/items/:mediaId')
  async removeItem(@Param('id') id: string, @Param('mediaId') mediaId: string) {
    await this.watchlistService.removeItem(id, mediaId);
    return { success: true, message: 'Item removed from watchlist' };
  }

  @Put(':id/items/reorder')
  @Post(':id/items/reorder')
  async reorderItems(@Param('id') id: string, @Body() body: { mediaIds?: string[]; itemIds?: string[] }) {
    const ids = body.mediaIds || body.itemIds || [];
    const result = await this.watchlistService.reorderItems(id, ids);
    return { success: true, data: result };
  }

  @Get('check/:userId/:mediaId')
  async checkInList(@Param('userId') userId: string, @Param('mediaId') mediaId: string) {
    const inList = await this.watchlistService.checkInList(userId, mediaId);
    return { success: true, data: { inList } };
  }
}
