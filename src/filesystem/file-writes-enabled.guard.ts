import { type CanActivate, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { readFilesystemConfig } from './filesystem-config';

@Injectable()
export class FileWritesEnabledGuard implements CanActivate {
  constructor(private readonly configService: ConfigService) {}

  canActivate(): boolean {
    if (!readFilesystemConfig(this.configService).writesEnabled) {
      throw new NotFoundException();
    }
    return true;
  }
}
