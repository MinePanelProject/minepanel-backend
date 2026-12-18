import { type CanActivate, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { parseConsoleFlag } from './console-config';

@Injectable()
export class ConsoleEnabledGuard implements CanActivate {
  constructor(private readonly configService: ConfigService) {}

  canActivate(): boolean {
    const flag = parseConsoleFlag(this.configService.get<string>('SERVER_CONSOLE_ENABLED'));
    if (!flag.enabled) {
      throw new NotFoundException();
    }
    return true;
  }
}
