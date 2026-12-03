import crypto from 'node:crypto';

import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { decodeProtectedHeader, errors, type JWTPayload, jwtVerify, SignJWT } from 'jose';
import { ObjectId } from 'mongodb';
import { z } from 'zod';

import { dependencyContainer } from '../../dependencies.js';
import { DependencyToken } from '../dependencyContainer/types.js';
import { durationToSeconds } from '../utils/duration.js';
import { getSigningKeys } from './keys.js';

const LEGACY_REFRESH_COOKIE = 'refreshToken';

const verifiedPayloadSchema = z.looseObject({
    sub: z.string().optional().catch(undefined),
    id: z.string().optional().catch(undefined),
    username: z.string().optional().catch(undefined),
    // Tokens issued before tokenType existed carry no claim
    tokenType: z.enum(['access', 'refresh']).optional().catch(undefined),
});

export type VerifiedPayload = z.output<typeof verifiedPayloadSchema>;

type TokenType = NonNullable<VerifiedPayload['tokenType']>;

const ALGORITHM = 'HS256';
const ISSUER = 'kivo';

export const hashToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

const encodeSecret = (secret: string) => new TextEncoder().encode(secret);

export const issueTokens = async (user: { username: string; id: string }) => {
    const config = dependencyContainer.resolve(DependencyToken.Config);
    const asymmetric = getSigningKeys();
    const signingKey = asymmetric?.privateKey ?? encodeSecret(config.get('jwtSecret'));

    const header = asymmetric ? { alg: 'ES256', typ: 'JWT', kid: asymmetric.kid } : { alg: ALGORITHM, typ: 'JWT' };

    const build = (tokenType: TokenType, expirySeconds: number) =>
        new SignJWT({ username: user.username, id: user.id, tokenType })
            .setProtectedHeader(header)
            .setSubject(user.username)
            .setAudience('kivo')
            .setIssuer(ISSUER)
            .setIssuedAt()
            .setExpirationTime(Math.floor(Date.now() / 1000) + expirySeconds);

    return {
        accessToken: await build('access', durationToSeconds(config.get('accessTokenExpiry'))).sign(signingKey),
        // jti keeps rotated refresh tokens unique even when issued within the same second
        refreshToken: await build('refresh', durationToSeconds(config.get('refreshTokenExpiry')))
            .setJti(crypto.randomUUID())
            .sign(signingKey),
    };
};

/**
 * Verifies signature, expiry and audience. Throws jose errors on failure (JWTExpired when expired).
 * ES256 tokens verify against the public key, HS256 (legacy / key not configured) against the shared secret;
 * the algorithm list is fixed per key type so a token cannot pick its own verification method.
 */
export const verifyToken = async (token: string, secret: string): Promise<VerifiedPayload> => {
    let header: ReturnType<typeof decodeProtectedHeader>;

    try {
        header = decodeProtectedHeader(token);
    } catch {
        throw new errors.JWTInvalid('jwt malformed');
    }

    // Reject anything that is not a plain JWT up front. An absent typ is the legacy default and is accepted;
    // a present but non-JWT typ is not.
    if (header.typ !== undefined && header.typ !== 'JWT') {
        throw new errors.JWTInvalid('unsupported token type');
    }

    let payload: JWTPayload;

    if (header.alg === 'ES256') {
        const keys = getSigningKeys();

        if (!keys) throw new errors.JWTInvalid('asymmetric tokens are not accepted');
        ({ payload } = await jwtVerify(token, keys.publicKey, { algorithms: ['ES256'], audience: 'kivo' }));
    } else {
        ({ payload } = await jwtVerify(token, encodeSecret(secret), { algorithms: [ALGORITHM], audience: 'kivo' }));
    }

    const claims = verifiedPayloadSchema.safeParse(payload);

    if (!claims.success) {
        throw new Error('Unexpected token payload');
    }

    return claims.data;
};

const MAX_SESSIONS_PER_USER = 10;

// Tolerates a client firing two refreshes at once (two tabs) without treating it as token theft
export const ROTATION_GRACE_MS = 10_000;

export const createSession = async (username: string, refreshToken: string, familyId = new ObjectId().toString()) => {
    const database = dependencyContainer.resolve(DependencyToken.Database);
    const sessions = database.getCollection('sessions');

    await sessions.insertOne({
        _id: new ObjectId(),
        username,
        tokenHash: hashToken(refreshToken),
        createdAt: new Date(),
        familyId,
    });

    const active = await sessions.find({ username, rotatedAt: { $exists: false } }).toArray();

    if (active.length > MAX_SESSIONS_PER_USER) {
        const oldest = [...active]
            .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
            .slice(0, active.length - MAX_SESSIONS_PER_USER);

        await sessions.deleteMany({ _id: { $in: oldest.map((session) => session._id) } });
    }
};

const cookieOptions = () => {
    const config = dependencyContainer.resolve(DependencyToken.Config);

    return { httpOnly: true, secure: config.get('secure'), sameSite: config.get('sameSite') } as const;
};

// __Host- pins the cookie to this host over HTTPS; browsers reject it without Secure, so only use it when secure
const refreshCookieName = () =>
    dependencyContainer.resolve(DependencyToken.Config).get('secure')
        ? `__Host-${LEGACY_REFRESH_COOKIE}`
        : LEGACY_REFRESH_COOKIE;

/** Reads the current cookie, falling back to the pre-prefix name so existing sessions survive the rename. */
export const getRefreshCookie = (c: Context) =>
    getCookie(c, refreshCookieName()) ?? getCookie(c, LEGACY_REFRESH_COOKIE);

export const setRefreshCookie = (c: Context, refreshToken: string) => {
    const config = dependencyContainer.resolve(DependencyToken.Config);
    setCookie(c, refreshCookieName(), refreshToken, {
        ...cookieOptions(),
        path: '/',
        maxAge: durationToSeconds(config.get('refreshTokenExpiry')),
    });
};

export const clearRefreshCookie = (c: Context) => {
    deleteCookie(c, refreshCookieName(), { ...cookieOptions(), path: '/', maxAge: 0 });

    if (refreshCookieName() !== LEGACY_REFRESH_COOKIE) {
        deleteCookie(c, LEGACY_REFRESH_COOKIE, { ...cookieOptions(), maxAge: 0 });
    }
};

export const noStore = (c: Context) => {
    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');
};
