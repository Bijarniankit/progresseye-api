import {
  type ArgumentsHost,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import { ErrorCode } from "../errors/error-codes.enum";
import { ProblemExceptionFilter } from "./problem-exception.filter";

describe("ProblemExceptionFilter", () => {
  let filter: ProblemExceptionFilter;
  let mockReply: {
    status: jest.Mock;
    header: jest.Mock;
    send: jest.Mock;
  };
  let mockRequest: {
    url: string;
    method: string;
    headers: Record<string, string>;
    id: string;
  };
  let mockHost: {
    switchToHttp: () => {
      getResponse: () => typeof mockReply;
      getRequest: () => typeof mockRequest;
    };
  };

  beforeEach(() => {
    filter = new ProblemExceptionFilter();
    mockReply = {
      status: jest.fn().mockReturnThis(),
      header: jest.fn().mockReturnThis(),
      send: jest.fn(),
    };
    mockRequest = {
      url: "/api/v1/test",
      method: "GET",
      headers: { "x-request-id": "test-req-123" },
      id: "req-internal-1",
    };
    mockHost = {
      switchToHttp: () => ({
        getResponse: () => mockReply,
        getRequest: () => mockRequest,
      }),
    };
  });

  it("should format NotFoundException into RFC 9457 problem+json", () => {
    const exception = new NotFoundException("Resource was not found");

    filter.catch(exception, mockHost as unknown as ArgumentsHost);

    expect(mockReply.status).toHaveBeenCalledWith(HttpStatus.NOT_FOUND);
    expect(mockReply.header).toHaveBeenCalledWith("Content-Type", "application/problem+json");
    expect(mockReply.send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "/errors/NOT_FOUND",
        status: HttpStatus.NOT_FOUND,
        title: "Resource Not Found",
        detail: "Resource was not found",
        code: ErrorCode.NOT_FOUND,
        traceId: "test-req-123",
      }),
    );
  });

  it("should format unexpected errors into 500 INTERNAL_SERVER_ERROR", () => {
    const error = new Error("Database network failure");

    filter.catch(error, mockHost as unknown as ArgumentsHost);

    expect(mockReply.status).toHaveBeenCalledWith(HttpStatus.INTERNAL_SERVER_ERROR);
    expect(mockReply.send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "/errors/INTERNAL_SERVER_ERROR",
        status: HttpStatus.INTERNAL_SERVER_ERROR,
        code: ErrorCode.INTERNAL_SERVER_ERROR,
      }),
    );
  });

  it("should preserve specific ErrorCode when passed in BadRequestException payload", () => {
    const exception = new BadRequestException({
      code: ErrorCode.SPAM_VERIFICATION_FAILED,
      message: "Spam verification failed",
    });

    filter.catch(exception, mockHost as unknown as ArgumentsHost);

    expect(mockReply.status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
    expect(mockReply.header).toHaveBeenCalledWith("Content-Type", "application/problem+json");
    expect(mockReply.send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "/errors/SPAM_VERIFICATION_FAILED",
        status: HttpStatus.BAD_REQUEST,
        title: "Bad Request",
        detail: "Spam verification failed",
        code: ErrorCode.SPAM_VERIFICATION_FAILED,
        traceId: "test-req-123",
      }),
    );
  });

  it("should preserve explicit ErrorCode and blockedPermissions on ForbiddenException", () => {
    const exception = new ForbiddenException({
      code: ErrorCode.PRIVILEGE_ESCALATION_PREVENTED,
      message: "Privilege escalation prevented",
      blockedPermissions: ["identity.role.delete"],
    });

    filter.catch(exception, mockHost as unknown as ArgumentsHost);

    expect(mockReply.status).toHaveBeenCalledWith(HttpStatus.FORBIDDEN);
    expect(mockReply.send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "/errors/PRIVILEGE_ESCALATION_PREVENTED",
        status: HttpStatus.FORBIDDEN,
        code: ErrorCode.PRIVILEGE_ESCALATION_PREVENTED,
        detail: "Privilege escalation prevented",
        blockedPermissions: ["identity.role.delete"],
      }),
    );
  });

  it("should reject unknown/client-supplied code strings and fall back to status code", () => {
    const exception = new ForbiddenException({
      code: "CLIENT_INJECTED_CODE",
      message: "Access denied",
    });

    filter.catch(exception, mockHost as unknown as ArgumentsHost);

    expect(mockReply.status).toHaveBeenCalledWith(HttpStatus.FORBIDDEN);
    expect(mockReply.send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "/errors/FORBIDDEN",
        status: HttpStatus.FORBIDDEN,
        code: ErrorCode.FORBIDDEN,
        detail: "Access denied",
      }),
    );
  });

  it("should fall back to status-based ErrorCode for exceptions without an explicit code", () => {
    filter.catch(new UnauthorizedException("Bad token"), mockHost as unknown as ArgumentsHost);
    expect(mockReply.send).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: HttpStatus.UNAUTHORIZED, code: ErrorCode.UNAUTHORIZED }),
    );

    filter.catch(new ConflictException("Already exists"), mockHost as unknown as ArgumentsHost);
    expect(mockReply.send).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: HttpStatus.CONFLICT, code: ErrorCode.CONFLICT }),
    );

    filter.catch(
      new HttpException("Payload too large", HttpStatus.PAYLOAD_TOO_LARGE),
      mockHost as unknown as ArgumentsHost,
    );
    expect(mockReply.send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        status: HttpStatus.PAYLOAD_TOO_LARGE,
        code: ErrorCode.PAYLOAD_TOO_LARGE,
      }),
    );

    filter.catch(
      new HttpException("Service unavailable", HttpStatus.SERVICE_UNAVAILABLE),
      mockHost as unknown as ArgumentsHost,
    );
    expect(mockReply.send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        status: HttpStatus.SERVICE_UNAVAILABLE,
        code: ErrorCode.SERVICE_UNAVAILABLE,
      }),
    );

    filter.catch(
      new BadRequestException({ code: ErrorCode.BAD_REQUEST, message: "Malformed request" }),
      mockHost as unknown as ArgumentsHost,
    );
    expect(mockReply.send).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: HttpStatus.BAD_REQUEST, code: ErrorCode.BAD_REQUEST }),
    );
  });

  it("should set Retry-After header and RATE_LIMIT_EXCEEDED code on 429", () => {
    const mockReplyWithGetter = {
      ...mockReply,
      getHeader: jest.fn().mockReturnValue(undefined),
    };
    const hostWithGetter = {
      switchToHttp: () => ({
        getResponse: () => mockReplyWithGetter,
        getRequest: () => mockRequest,
      }),
    };

    filter.catch(
      new HttpException("Too many requests", HttpStatus.TOO_MANY_REQUESTS),
      hostWithGetter as unknown as ArgumentsHost,
    );

    expect(mockReplyWithGetter.status).toHaveBeenCalledWith(HttpStatus.TOO_MANY_REQUESTS);
    expect(mockReplyWithGetter.header).toHaveBeenCalledWith("Retry-After", "900");
    expect(mockReplyWithGetter.send).toHaveBeenCalledWith(
      expect.objectContaining({
        status: HttpStatus.TOO_MANY_REQUESTS,
        code: ErrorCode.RATE_LIMIT_EXCEEDED,
      }),
    );
  });
});
