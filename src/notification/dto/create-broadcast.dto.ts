export class CreateBroadcastDto {
  title!: string;
  message!: string;
  type?: 'SYSTEM' | 'PROMO' | 'REWARD' | 'MOVIE' | 'UPDATE';
  imageUrl?: string;
  actionUrl?: string;
  targetType?: 'ALL' | 'SELECTED';
  targetUserIds?: string[];
  sentBy?: string;
}
