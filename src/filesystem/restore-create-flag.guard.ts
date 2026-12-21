import { type CanActivate, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { readFilesystemConfig } from './filesystem-config';

@Injectable()
export class RestoreCreateFlagGuard implements CanActivate {
  constructor(private readonly configService: ConfigService) {}

  canActivate(): boolean {
    const config = readFilesystemConfig(this.configService);
    if (!config.enabled || !config.restoreEnabled) {
      throw new NotFoundException();
    }
    return true;
  }
}
