import { Controller, Post, Body, UseGuards } from '@nestjs/common';
import { S3Service } from '../s3/s3.service';
import { v4 as uuidv4 } from 'uuid';
import { AdminAuthGuard } from '../auth/admin-auth.guard';

@Controller('admin/upload')
@UseGuards(AdminAuthGuard)
export class MediaUploadController {
  constructor(private readonly s3Service: S3Service) {}

  @Post('presigned-url')
  async getUploadUrl(
    @Body('fileName') fileName: string,
    @Body('contentType') contentType: string,
    @Body('type') type: 'MOVIE' | 'POSTER' | 'BACKDROP' | 'AD' | 'SUBTITLE' | 'AUDIO' | 'THUMBNAIL' | 'SERIES'
  ) {
    const safeName = fileName || 'asset.bin';
    const extension = safeName.includes('.') ? safeName.split('.').pop() : 'bin';

    let finalContentType = contentType;
    if (!finalContentType || finalContentType.trim() === '') {
      const ext = extension?.toLowerCase();
      const mimeMap: Record<string, string> = {
        mp4: 'video/mp4',
        mkv: 'video/x-matroska',
        webm: 'video/webm',
        mov: 'video/quicktime',
        avi: 'video/x-msvideo',
        ts: 'video/mp2t',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        png: 'image/png',
        webp: 'image/webp',
        gif: 'image/gif',
        vtt: 'text/vtt',
        srt: 'application/x-subrip',
        mp3: 'audio/mpeg',
        m4a: 'audio/mp4',
        aac: 'audio/aac',
        wav: 'audio/wav',
      };
      finalContentType = (ext && mimeMap[ext]) || 'application/octet-stream';
    }

    let folder = 'movie';
    const upperType = String(type || 'MOVIE').toUpperCase();
    if (upperType === 'AD') folder = 'campaigns';
    else if (upperType === 'POSTER') folder = 'poster';
    else if (upperType === 'BACKDROP') folder = 'backdrop';
    else if (upperType === 'MOVIE') folder = 'movie';
    else if (upperType === 'SERIES') folder = 'movie';
    else if (upperType === 'SUBTITLE') folder = 'subtitles';
    else if (upperType === 'AUDIO') folder = 'audio';
    else if (upperType === 'THUMBNAIL') folder = 'thumbnails';
    else folder = type.toLowerCase();

    const key = `${folder}/${uuidv4()}.${extension}`;
    const url = await this.s3Service.getPresignedUploadUrl(key, finalContentType);

    return {
      success: true,
      uploadUrl: url,
      fileKey: key,
      publicUrl: this.s3Service.getFileUrl(key),
      contentType: finalContentType,
    };
  }
}
