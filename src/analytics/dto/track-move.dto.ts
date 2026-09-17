export class TrackMoveDto {
  userId?: string;
  uid?: string;
  sessionId?: string;
  category!: 'AUTH' | 'NAVIGATION' | 'VIDEO' | 'AD' | 'WALLET' | 'SEARCH' | 'NOTIFICATION' | 'REFERRAL';
  action!: string;
  screen?: string;
  targetId?: string;
  metadata?: any;
  platform?: string;
}

export class BatchTrackMoveDto {
  moves!: TrackMoveDto[];
}
