import { Injectable, OnModuleInit, Logger } from '@nestjs/common';
import * as admin from 'firebase-admin';
import * as fs from 'fs';
import * as path from 'path';

@Injectable()
export class FirebaseService implements OnModuleInit {
  private readonly logger = new Logger(FirebaseService.name);

  onModuleInit() {
    if (admin.apps.length > 0) return;

    const candidates = [
      process.env.FIREBASE_SERVICE_ACCOUNT_PATH,
      path.resolve(process.cwd(), 'my-kuber-app-firebase-adminsdk-fbsvc-026e60eec4.json'),
      path.resolve(process.cwd(), 'firebase-service-account.json'),
    ].filter((p): p is string => Boolean(p));

    const serviceAccountPath = candidates.find((p) => fs.existsSync(p));

    if (!serviceAccountPath) {
      this.logger.warn(
        'Firebase Admin SDK not initialized: no service account JSON found (checked FIREBASE_SERVICE_ACCOUNT_PATH, my-kuber-app-firebase-adminsdk-fbsvc-026e60eec4.json, firebase-service-account.json).',
      );
      return;
    }

    try {
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccountPath),
      });
      this.logger.log('🔥 Firebase Admin SDK initialized successfully');
    } catch (error: any) {
      this.logger.warn(`Firebase Admin SDK initialization failed: ${error?.message || error}`);
    }
  }

  async verifyIdToken(idToken: string) {
    try {
      const decodedToken = await admin.auth().verifyIdToken(idToken);
      return decodedToken;
    } catch (error) {
      this.logger.error('Invalid token verification attempt');
      throw new Error('Unauthorized: Invalid Firebase token');
    }
  }
}
