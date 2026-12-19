import { type CanActivate, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { readFilesystemConfig } from './filesystem-config';

@Injectable()
export class FilesystemsEnabledGuard implements CanActivate {
  constructor(private readonly configService: ConfigService) {}

  canActivate(): boolean {
    if (!readFilesystemConfig(this.configService).enabled) {
      throw new NotFoundException();
    }
    return true;
  }
}
