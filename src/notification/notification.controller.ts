import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { NotificationService } from './notification.service';
import { CreateBroadcastDto } from './dto/create-broadcast.dto';
import { AdminAuthGuard } from '../auth/admin-auth.guard';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';

@Controller()
export class NotificationController {
  constructor(private readonly notifService: NotificationService) {}

  // ===========================================================================
  // ADMIN BROADCAST ENDPOINTS
  // ===========================================================================

  @Post('admin/notifications/broadcast')
  @UseGuards(AdminAuthGuard)
  async adminBroadcast(@Body() dto: CreateBroadcastDto, @Req() req: any) {
    const adminUser = req.user?.name || req.user?.email || 'ADMIN';
    return this.notifService.broadcast({
      ...dto,
      sentBy: adminUser,
    });
  }

  @Get('admin/notifications/broadcasts')
  @UseGuards(AdminAuthGuard)
  async adminGetBroadcasts(
    @Query('page') page = '1',
    @Query('limit') limit = '20',
  ) {
    return this.notifService.getAdminBroadcasts(Number(page), Number(limit));
  }

  @Delete('admin/notifications/broadcasts/:id')
  @UseGuards(AdminAuthGuard)
  async adminDeleteBroadcast(@Param('id') id: string) {
    return this.notifService.deleteAdminBroadcast(id);
  }

  @Get('admin/notifications/users')
  @UseGuards(AdminAuthGuard)
  async adminGetUsersForSelection(
    @Query('search') search?: string,
    @Query('page') page = '1',
    @Query('limit') limit = '50',
  ) {
    return this.notifService.getUsersForSelection(search, Number(page), Number(limit));
  }

  // ===========================================================================
  // CLIENT USER NOTIFICATION ENDPOINTS
  // ===========================================================================

  @Get('notifications')
  @UseGuards(JwtAuthGuard)
  async getUserNotifications(
    @Req() req: any,
    @Query('type') type?: string,
    @Query('unreadOnly') unreadOnly?: string,
    @Query('page') page = '1',
    @Query('limit') limit = '20',
  ) {
    const userId = req.user?.sub || req.user?.id;
    return this.notifService.getUserNotifications(userId, {
      type,
      unreadOnly: unreadOnly === 'true',
      page: Number(page),
      limit: Number(limit),
    });
  }

  @Get('notifications/unread-count')
  @UseGuards(JwtAuthGuard)
  async getUnreadCount(@Req() req: any) {
    const userId = req.user?.sub || req.user?.id;
    return this.notifService.getUnreadCount(userId);
  }

  @Put('notifications/:id/read')
  @UseGuards(JwtAuthGuard)
  async markAsRead(@Req() req: any, @Param('id') id: string) {
    const userId = req.user?.sub || req.user?.id;
    return this.notifService.markAsRead(userId, id);
  }

  @Put('notifications/read-all')
  @UseGuards(JwtAuthGuard)
  async markAllAsRead(@Req() req: any) {
    const userId = req.user?.sub || req.user?.id;
    return this.notifService.markAllAsRead(userId);
  }

  @Delete('notifications/:id')
  @UseGuards(JwtAuthGuard)
  async dismissNotification(@Req() req: any, @Param('id') id: string) {
    const userId = req.user?.sub || req.user?.id;
    return this.notifService.dismissNotification(userId, id);
  }

  @Post('notifications/push-token')
  async registerPushToken(
    @Req() req: any,
    @Body('token') token: string,
    @Body('platform') platform?: string,
    @Body('deviceInfo') deviceInfo?: string,
  ) {
    // Allows token registration even if unauthenticated (e.g., initial app launch)
    const userId = req.user?.sub || req.user?.id || null;
    return this.notifService.registerPushToken(userId, token, platform, deviceInfo);
  }
}
