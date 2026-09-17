// S3Service implementation with cleaned getBucketMetrics
import { Injectable, InternalServerErrorException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, ListObjectsV2Command, DeleteObjectsCommand, ListMultipartUploadsCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import * as fs from 'fs';

@Injectable()
export class S3Service {
  private s3Client: S3Client;
  private bucketName: string;

  constructor(private configService: ConfigService) {
    this.s3Client = new S3Client({
      region: this.configService.get<string>('AWS_REGION') || 'ap-south-1',
      credentials: {
        accessKeyId: this.configService.get<string>('AWS_ACCESS_KEY_ID') || '',
        secretAccessKey: this.configService.get<string>('AWS_SECRET_ACCESS_KEY') || '',
      },
    });
    this.bucketName = this.configService.get<string>('AWS_S3_BUCKET_NAME') || '';
  }

  async getPresignedUploadUrl(key: string, contentType: string): Promise<string> {
    try {
      const command = new PutObjectCommand({
        Bucket: this.bucketName,
        Key: key,
        ContentType: contentType,
      });

      // URL expires in 1 hour (3600 seconds)
      const url = await getSignedUrl(this.s3Client, command, { expiresIn: 3600 });
      return url;
    } catch (error) {
      console.error('❌ [S3_PRESIGNED_URL_ERROR]', error);
      throw new InternalServerErrorException('Could not generate upload URL');
    }
  }

  getFileUrl(key: string): string {
    const cdnUrl = this.configService.get<string>('AWS_CLOUDFRONT_URL');
    if (cdnUrl) {
      return `${cdnUrl}/${key}`;
    }
    return `https://${this.bucketName}.s3.${this.configService.get<string>('AWS_REGION')}.amazonaws.com/${key}`;
  }

  extractKey(url: string): string {
    if (!url) return '';

    // If it's already a signed URL, we should only extract the base key
    let cleanUrl = url.split('?')[0];

    // If it's a full S3/CloudFront URL, extract the path after the domain
    if (cleanUrl.includes('.amazonaws.com/')) {
      return cleanUrl.split('.amazonaws.com/')[1];
    }

    const cdnUrl = this.configService.get<string>('AWS_CLOUDFRONT_URL');
    if (cdnUrl && cleanUrl.includes(cdnUrl)) {
      return cleanUrl.split(cdnUrl + '/')[1] || cleanUrl.split(cdnUrl)[1];
    }

    // If it's a full https?:// URL but not S3/CDN, it might be an external asset
    if (cleanUrl.startsWith('http')) {
      try {
        const parsed = new URL(cleanUrl);
        return parsed.pathname.startsWith('/') ? parsed.pathname.substring(1) : parsed.pathname;
      } catch (e) {
        return cleanUrl;
      }
    }

    return cleanUrl;
  }

  getPublicUrl(urlOrKey: string): string {
    if (!urlOrKey) return urlOrKey;
    if (urlOrKey.startsWith('http://') || urlOrKey.startsWith('https://')) {
      const isS3 = urlOrKey.includes('.amazonaws.com/');
      const cdnUrl = this.configService.get<string>('AWS_CLOUDFRONT_URL');
      const isCDN = cdnUrl && urlOrKey.includes(cdnUrl);
      if (isS3 || isCDN) {
        const key = this.extractKey(urlOrKey);
        return this.getFileUrl(key);
      }
      return urlOrKey;
    }
    return this.getFileUrl(urlOrKey);
  }

  async getSignedFileUrl(urlOrKey: string, expiresIn: number = 3600): Promise<string> {
    if (!urlOrKey) return urlOrKey;

    // Don't re-sign if it's already a fresh signed URL (contains X-Amz-Signature)
    if (urlOrKey.includes('X-Amz-Signature') || urlOrKey.includes('AWSAccessKeyId')) {
      return urlOrKey;
    }

    try {
      const key = this.extractKey(urlOrKey);
      if (!key) return urlOrKey;

      const command = new GetObjectCommand({
        Bucket: this.bucketName,
        Key: key,
      });
      return await getSignedUrl(this.s3Client, command, { expiresIn });
    } catch (error) {
      console.error('❌ [S3_SIGNED_URL_ERROR]', error);
      return urlOrKey;
    }
  }

  async uploadFile(localPath: string, key: string, contentType: string): Promise<string> {
    try {
      const fileStream = fs.createReadStream(localPath);
      const fileStats = fs.statSync(localPath);
      const command = new PutObjectCommand({
        Bucket: this.bucketName,
        Key: key,
        Body: fileStream,
        ContentLength: fileStats.size,
        ContentType: contentType,
      });

      await this.s3Client.send(command);
      return this.getFileUrl(key);
    } catch (error) {
      console.error('❌ [S3_UPLOAD_ERROR]', error);
      throw new InternalServerErrorException('Failed to upload file to S3');
    }
  }

  async deleteFile(key: string): Promise<void> {
    try {
      const command = new DeleteObjectCommand({
        Bucket: this.bucketName,
        Key: key,
      });
      await this.s3Client.send(command);
    } catch (error) {
      console.error('❌ [S3_DELETE_FILE_ERROR]', error);
    }
  }

  async deleteFolder(prefix: string): Promise<void> {
    try {
      // 1. List all objects in the "folder"
      const listCommand = new ListObjectsV2Command({
        Bucket: this.bucketName,
        Prefix: prefix,
      });
      const list = await this.s3Client.send(listCommand);

      if (!list.Contents || list.Contents.length === 0) return;

      // 2. Delete all objects
      const deleteCommand = new DeleteObjectsCommand({
        Bucket: this.bucketName,
        Delete: {
          Objects: list.Contents.map((c) => ({ Key: c.Key })),
        },
      });
      await this.s3Client.send(deleteCommand);

      // 3. If there are more than 1000 objects (S3 limit), we might need recursion,
      // but for media folders it's unlikely to exceed 1000 segments.
    } catch (error) {
      console.error('❌ [S3_DELETE_FOLDER_ERROR]', error);
    }
  }

  /**
   * Gather S3 bucket telemetry: total size, object count, storage class distribution, multipart uploads.
   * Returns a plain object suitable for API consumption.
   */
  async getBucketMetrics(): Promise<{
    totalSize: number;
    totalObjects: number;
    storageClass: Record<string, number>;
    multipartUploads: number;
    lastModified: string;
  }> {
    let continuationToken: string | undefined = undefined;
    let totalSize = 0;
    let totalObjects = 0;
    const storageClass: Record<string, number> = {};
    let lastModified = '';

    // Paginate through all objects
    do {
      const listCmd = new ListObjectsV2Command({
        Bucket: this.bucketName,
        Prefix: '',
        ContinuationToken: continuationToken,
      });
      const resp: any = await this.s3Client.send(listCmd);
      const contents = resp.Contents ?? [];
      for (const obj of contents) {
        totalObjects++;
        const size = obj.Size ?? 0;
        totalSize += size;
        const sc = obj.StorageClass ?? 'STANDARD';
        storageClass[sc] = (storageClass[sc] ?? 0) + 1;
        if (obj.LastModified) {
          const lm = new Date(obj.LastModified).toISOString();
          if (!lastModified || lm > lastModified) lastModified = lm;
        }
      }
      continuationToken = resp.NextContinuationToken;
    } while (continuationToken);

    // Multipart uploads (in‑progress uploads)
    let multipartUploads = 0;
    try {
      const multipartCmd = new ListMultipartUploadsCommand({
        Bucket: this.bucketName,
      });
      const multipartResp = await this.s3Client.send(multipartCmd);
      multipartUploads = multipartResp.Uploads?.length ?? 0;
    } catch (e) {
      console.error('❌ [S3_MULTIPART_LIST_ERROR]', e);
    }

    return { totalSize, totalObjects, storageClass, multipartUploads, lastModified };
  }

  /**
   * Calculates the total size and file count for a specific prefix (e.g. media/id)
   */
  async getFolderSize(prefix: string): Promise<{ size: number; count: number }> {
    let continuationToken: string | undefined = undefined;
    let size = 0;
    let count = 0;
    try {
      do {
        const listCmd = new ListObjectsV2Command({
          Bucket: this.bucketName,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        });
        const resp: any = await this.s3Client.send(listCmd);
        const contents = resp.Contents ?? [];
        for (const obj of contents) {
          count++;
          size += obj.Size ?? 0;
        }
        continuationToken = resp.NextContinuationToken;
      } while (continuationToken);
    } catch (e) {
      console.error('❌ [S3_FOLDER_SIZE_ERROR]', e);
    }
    return { size, count };
  }
}
