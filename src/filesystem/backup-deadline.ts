export const formatHelperDeadline = (deadline: Date): string =>
  new Date(Math.ceil(deadline.getTime() / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/u, 'Z');
