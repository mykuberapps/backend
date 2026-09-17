import { Injectable, OnModuleInit, Logger } from '@nestjs/common';
import * as admin from 'firebase-admin';
import * as path from 'path';

@Injectable()
export class FirebaseService implements OnModuleInit {
  private readonly logger = new Logger(FirebaseService.name);

  onModuleInit() {
    if (admin.apps.length === 0) {
      try {
        const serviceAccountPath = path.resolve(process.cwd(), 'my-kuber-app-firebase-adminsdk-fbsvc-026e60eec4.json');
        
        admin.initializeApp({
          credential: admin.credential.cert(serviceAccountPath),
        });

        this.logger.log('🔥 Firebase Admin SDK initialized successfully');
      } catch (error) {
        this.logger.error('❌ Failed to initialize Firebase Admin. Did you add firebase-service-account.json?');
        // Fallback for development if file is missing (will error on verification)
        admin.initializeApp();
      }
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
