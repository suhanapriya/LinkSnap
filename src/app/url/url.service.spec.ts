import { Test, TestingModule } from '@nestjs/testing';
import { UrlService, CreateResult } from './url.service';
import { Url } from './entities';
import { URL_REPOSITORY } from './constants';
import { DATA_SOURCE } from '../db/constants';
import { QueryFailedError } from 'typeorm';

// Helper to create a mock Url entity
function makeUrl(overrides: Partial<Url> = {}): Url {
  const url = new Url();
  url.id = overrides.id ?? 'test-uuid';
  url.originalUrl = overrides.originalUrl ?? 'https://www.google.com';
  url.shortKey = overrides.shortKey ?? 'abc12345';
  url.createdAt = overrides.createdAt ?? new Date();
  url.updatedAt = overrides.updatedAt ?? new Date();
  url.expiresAt = overrides.expiresAt ?? new Date(Date.now() + 86400000);
  url.clicks = overrides.clicks ?? 0;
  return url;
}

// Helper to create a QueryFailedError that mimics a Postgres unique violation
function makeUniqueViolationError(): QueryFailedError {
  const driverError: any = new Error('duplicate key');
  driverError.code = '23505';
  driverError.detail = 'Key ("shortKey")=(abc12345) already exists.';
  // QueryFailedError constructor: (query, parameters, driverError)
  const error = new QueryFailedError('INSERT INTO ...', [], driverError);
  // The code is typically attached to the error itself by TypeORM
  (error as any).code = '23505';
  return error;
}

describe('UrlService', () => {
  let service: UrlService;
  let mockUrlRepository: any;
  let mockDataSource: any;

  beforeEach(async () => {
    mockUrlRepository = {
      findOne: jest.fn(),
      create: jest.fn((data) => {
        const url = new Url();
        Object.assign(url, data);
        return url;
      }),
      save: jest.fn((entity) => {
        const saved = { ...entity, id: 'new-uuid' };
        return Promise.resolve(saved);
      }),
    };

    mockDataSource = {};

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UrlService,
        { provide: URL_REPOSITORY, useValue: mockUrlRepository },
        { provide: DATA_SOURCE, useValue: mockDataSource },
      ],
    }).compile();

    service = module.get<UrlService>(UrlService);
  });

  describe('create', () => {
    it('should create a new short URL for a new originalUrl', async () => {
      // No existing URL found
      mockUrlRepository.findOne.mockResolvedValue(null);

      const input = makeUrl({ originalUrl: 'https://www.example.com' });
      const result: CreateResult = await service.create(input);

      expect(result.isExisting).toBe(false);
      expect(result.url.originalUrl).toBe('https://www.example.com');
      expect(result.url.shortKey).toBeDefined();
      expect(result.url.shortKey).toHaveLength(8); // crypto.randomBytes(4).toString('hex') = 8 hex chars
      expect(mockUrlRepository.save).toHaveBeenCalledTimes(1);
    });

    it('should return existing short URL when the same URL is shortened again (idempotent)', async () => {
      const existingUrl = makeUrl({
        id: 'existing-uuid',
        originalUrl: 'https://www.google.com',
        shortKey: 'existkey',
        expiresAt: new Date(Date.now() + 86400000), // not expired
      });

      // findOne returns the existing URL (simulates lookup by originalUrl)
      mockUrlRepository.findOne.mockResolvedValue(existingUrl);

      const input = makeUrl({ originalUrl: 'https://www.google.com' });
      const result: CreateResult = await service.create(input);

      expect(result.isExisting).toBe(true);
      expect(result.url.shortKey).toBe('existkey');
      expect(result.url.id).toBe('existing-uuid');
      // save should NOT be called — we returned the existing one
      expect(mockUrlRepository.save).not.toHaveBeenCalled();
    });

    it('should reproduce the original bug scenario: shortening same URL twice no longer throws', async () => {
      // === THIS IS THE BUG REPRODUCTION ===
      //
      // BEFORE THE FIX:
      //   1. First call: generateShortKey finds no existing URL → generates random key → save succeeds
      //   2. Second call: generateShortKey finds the existing URL → returns the SAME shortKey
      //      BUT create() still calls repository.save() with a NEW entity using that key
      //      → Postgres throws: duplicate key value violates unique constraint
      //      → 500 Internal Server Error
      //
      // AFTER THE FIX:
      //   create() checks for existing URL FIRST and returns it directly (never calling save)

      // First call — no existing URL
      mockUrlRepository.findOne.mockResolvedValueOnce(null);
      const input1 = makeUrl({ originalUrl: 'https://www.google.com' });
      const result1 = await service.create(input1);
      expect(result1.isExisting).toBe(false);
      expect(mockUrlRepository.save).toHaveBeenCalledTimes(1);

      // Second call — existing URL found
      const savedUrl = makeUrl({
        id: 'saved-uuid',
        originalUrl: 'https://www.google.com',
        shortKey: result1.url.shortKey,
      });
      mockUrlRepository.findOne.mockResolvedValue(savedUrl);
      mockUrlRepository.save.mockClear();

      const input2 = makeUrl({ originalUrl: 'https://www.google.com' });
      const result2 = await service.create(input2);

      // Should return the existing URL without trying to insert
      expect(result2.isExisting).toBe(true);
      expect(result2.url.shortKey).toBe(result1.url.shortKey);
      expect(mockUrlRepository.save).not.toHaveBeenCalled();
    });

    it('should create a new short URL when the existing one is expired', async () => {
      const expiredUrl = makeUrl({
        originalUrl: 'https://www.expired.com',
        shortKey: 'oldkey00',
        expiresAt: new Date(Date.now() - 86400000), // expired yesterday
      });

      // First findOne (for originalUrl lookup) returns the expired URL
      mockUrlRepository.findOne.mockResolvedValueOnce(expiredUrl);
      // Second findOne (if any) returns null
      mockUrlRepository.findOne.mockResolvedValue(null);

      const input = makeUrl({ originalUrl: 'https://www.expired.com' });
      const result = await service.create(input);

      expect(result.isExisting).toBe(false);
      expect(result.url.shortKey).not.toBe('oldkey00');
      expect(mockUrlRepository.save).toHaveBeenCalledTimes(1);
    });

    it('should retry on random short key collision and succeed', async () => {
      // No existing URL for this originalUrl
      mockUrlRepository.findOne.mockResolvedValue(null);

      // First save throws unique violation, second succeeds
      mockUrlRepository.save
        .mockRejectedValueOnce(makeUniqueViolationError())
        .mockImplementationOnce((entity: any) =>
          Promise.resolve({ ...entity, id: 'retry-uuid' }),
        );

      const input = makeUrl({ originalUrl: 'https://www.unique.com' });
      const result = await service.create(input);

      expect(result.isExisting).toBe(false);
      expect(result.url.id).toBe('retry-uuid');
      expect(mockUrlRepository.save).toHaveBeenCalledTimes(2);
    });

    it('should throw after exhausting all retry attempts on collision', async () => {
      // No existing URL
      mockUrlRepository.findOne.mockResolvedValue(null);

      // Every save attempt throws unique violation
      mockUrlRepository.save.mockRejectedValue(makeUniqueViolationError());

      const input = makeUrl({ originalUrl: 'https://www.collision.com' });

      await expect(service.create(input)).rejects.toThrow();
      // Should have attempted exactly MAX_KEY_GENERATION_ATTEMPTS (5) times
      expect(mockUrlRepository.save).toHaveBeenCalledTimes(5);
    });

    it('should re-throw non-collision database errors immediately', async () => {
      mockUrlRepository.findOne.mockResolvedValue(null);

      const dbError = new Error('Connection refused');
      mockUrlRepository.save.mockRejectedValue(dbError);

      const input = makeUrl({ originalUrl: 'https://www.broken.com' });

      await expect(service.create(input)).rejects.toThrow('Connection refused');
      expect(mockUrlRepository.save).toHaveBeenCalledTimes(1);
    });
  });

  describe('getOriginalUrl', () => {
    it('should return the original URL and increment clicks', async () => {
      const url = makeUrl({ clicks: 5 });
      mockUrlRepository.findOne.mockResolvedValue(url);

      const result = await service.getOriginalUrl('abc12345');

      expect(result).toBe('https://www.google.com');
      expect(url.clicks).toBe(6);
      expect(mockUrlRepository.save).toHaveBeenCalledWith(url);
    });

    it('should return null for non-existent short key', async () => {
      mockUrlRepository.findOne.mockResolvedValue(null);

      const result = await service.getOriginalUrl('nonexist');

      expect(result).toBeNull();
    });

    it('should throw for expired URL', async () => {
      const expiredUrl = makeUrl({
        expiresAt: new Date(Date.now() - 86400000),
      });
      mockUrlRepository.findOne.mockResolvedValue(expiredUrl);

      await expect(service.getOriginalUrl('abc12345')).rejects.toThrow();
    });
  });
});
