import { Injectable, Inject, Logger } from '@nestjs/common';
import { DataSource, Repository, QueryFailedError } from 'typeorm';
import * as crypto from 'crypto';
import { DATA_SOURCE } from '../db/constants';
import { URL_REPOSITORY } from './constants';
import { Url } from './entities';
import { CustomExceptionFactory } from '../exceptions/custom-exception.factory';
import { ErrorCode } from '../exceptions/error-codes';

const MAX_KEY_GENERATION_ATTEMPTS = 5;
const UNIQUE_VIOLATION_CODE = '23505';

export interface CreateResult {
  url: Url;
  isExisting: boolean;
}

@Injectable()
export class UrlService {
  private readonly logger = new Logger(UrlService.name);

  constructor(
    @Inject(URL_REPOSITORY)
    readonly urlRepository: Repository<Url>,
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
  ) {}

  async create(urlBody: Url): Promise<CreateResult> {
    // Check for an existing non-expired short link for this URL
    const existing = await this.findActiveByOriginalUrl(urlBody.originalUrl);
    if (existing) {
      return { url: existing, isExisting: true };
    }

    // Generate a new short key with retry on collision
    for (let attempt = 1; attempt <= MAX_KEY_GENERATION_ATTEMPTS; attempt++) {
      const shortKey = this.generateShortKey();
      const url = this.urlRepository.create({
        originalUrl: urlBody.originalUrl,
        shortKey,
        expiresAt: urlBody.expiresAt,
      });

      try {
        const saved = await this.urlRepository.save(url);
        return { url: saved, isExisting: false };
      } catch (error) {
        if (
          error instanceof QueryFailedError &&
          (error as any).code === UNIQUE_VIOLATION_CODE
        ) {
          this.logger.warn(
            `Short key collision on attempt ${attempt}/${MAX_KEY_GENERATION_ATTEMPTS}, retrying...`,
          );
          if (attempt === MAX_KEY_GENERATION_ATTEMPTS) {
            throw CustomExceptionFactory.create(
              ErrorCode.INTERNAL_SERVER_ERROR,
              'Failed to generate a unique short key after multiple attempts',
            );
          }
          continue;
        }
        throw error; // Re-throw non-collision errors
      }
    }

    // Unreachable, but satisfies TypeScript
    throw CustomExceptionFactory.create(ErrorCode.INTERNAL_SERVER_ERROR);
  }

  async getOriginalUrl(shortKey: string): Promise<string | null> {
    const url = await this.urlRepository.findOne({
      where: { shortKey },
    });

    if (!url) {
      return null;
    }

    if (url.expiresAt && url.expiresAt < new Date()) {
      // await this.urlRepository.remove(url);
      throw CustomExceptionFactory.create(ErrorCode.LINK_EXPIRED);
    }

    url.clicks += 1;
    await this.urlRepository.save(url);

    return url.originalUrl;
  }

  private async findActiveByOriginalUrl(
    originalUrl: string,
  ): Promise<Url | null> {
    const url = await this.urlRepository.findOne({
      where: { originalUrl },
    });

    if (!url) {
      return null;
    }

    // If expired, treat as non-existent so a fresh short link is created
    if (url.expiresAt && url.expiresAt < new Date()) {
      return null;
    }

    return url;
  }

  private generateShortKey(): string {
    return crypto.randomBytes(4).toString('hex');
  }
}
