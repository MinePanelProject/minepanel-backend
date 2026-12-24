declare global {
  namespace Express {
    interface Request {
      user?: {
        id: string;
        username: string;
        role: string;
      };
      /** Verified access-token exp epoch-ms set by JwtAuthGuard. */
      accessTokenExpiresAtMs?: number;
    }
  }
}

export {};
