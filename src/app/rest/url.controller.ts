import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Redirect,
  Res,
} from '@nestjs/common';
import { Response } from 'express';
import { UrlService } from '../url/url.service';
import { UrlReqDto } from './dtos/requests';
import { UrlMapper } from './mappers';
import { RateLimit } from '../rate-limiter/decorator/rate-limit.decorator';
import { ApiResponse, ApiTags } from '@nestjs/swagger';
import { RedirectResponseDto, UrlResDto } from './dtos/responses';

@ApiTags('URL')
@Controller('url')
export class UrlController {
  constructor(private readonly urlService: UrlService) {}

  @ApiResponse({
    status: 201,
    description: 'A new short URL has been created.',
    type: UrlResDto,
  })
  @ApiResponse({
    status: 200,
    description:
      'An existing short URL was found for this URL and returned (idempotent).',
    type: UrlResDto,
  })
  @Post()
  async shortenUrl(
    @Body() createUrlDto: UrlReqDto,
    @Res() res: Response,
  ): Promise<void> {
    const url = UrlMapper.toEntity(createUrlDto);
    const { url: urlEntity, isExisting } = await this.urlService.create(url);
    const responseDto = UrlMapper.toResponseDto(urlEntity);
    const status = isExisting ? HttpStatus.OK : HttpStatus.CREATED;
    res.status(status).json(responseDto);
  }

  @ApiResponse({
    status: 200,
    description: 'The company has been successfully retrieved.',
    type: RedirectResponseDto,
  })
  @Get(':shortKey')
  @RateLimit(10, 1 * 60 * 1000) // 100 requests per minute
  @Redirect()
  async redirectToOriginalUrl(@Param('shortKey') shortKey: string) {
    const originalUrl = await this.urlService.getOriginalUrl(shortKey);
    if (originalUrl) {
      return { url: originalUrl };
    } else {
      return { url: '/' }; // Redirect to home page if short URL not found
    }
  }
}
