export class AppError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly statusCode = 500,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Recurso não encontrado.') {
    super(message, 'not_found', 404);
  }
}

export class ValidationError extends AppError {
  constructor(message: string) {
    super(message, 'validation_error', 400);
  }
}

export class ConflictError extends AppError {
  constructor(message: string) {
    super(message, 'conflict', 409);
  }
}

export class InsufficientSpaceError extends AppError {
  constructor(
    readonly neededBytes: number,
    readonly availableBytes: number,
  ) {
    super(
      `Espaço insuficiente no CloudHD: precisa de ${neededBytes} bytes, disponível ${availableBytes}.`,
      'insufficient_space',
      507,
    );
  }
}

export class ProviderError extends AppError {
  constructor(
    message: string,
    code = 'provider_error',
    statusCode = 502,
    readonly retryable = false,
  ) {
    super(message, code, statusCode);
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
