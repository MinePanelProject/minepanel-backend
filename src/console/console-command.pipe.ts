import { BadRequestException } from '@nestjs/common';
import type { ConsoleCommandRequest } from './console.types';
import { parseConsoleRequestBody } from './console-command';

const parseConsoleCommandBody = (value: unknown): ConsoleCommandRequest => {
  try {
    return parseConsoleRequestBody(value);
  } catch {
    throw new BadRequestException({
      error: 'ValidationError',
      message: 'Validation failed',
    });
  }
};

export const consoleCommandPipe = {
  transform: parseConsoleCommandBody,
};
