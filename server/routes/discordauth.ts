import JellyfinAPI, { type JellyfinUserResponse } from '@server/api/jellyfin';
import { MediaServerType } from '@server/constants/server';
import { UserType } from '@server/constants/user';
import { getRepository } from '@server/datasource';
import { User } from '@server/entity/User';
import { Permission } from '@server/lib/permissions';
import { getSettings } from '@server/lib/settings';
import logger from '@server/logger';
import { getHostname } from '@server/utils/getHostname';
import { randomBytes } from 'crypto';
import { Router, type Request } from 'express';
import { z } from 'zod';

// Sign-in with Discord, backed by the Jellyfin Discord Authentication plugin
// (https://github.com/EvanTrow/Jellyfin-Discord-Auth). The plugin holds the
// OAuth credentials and the Discord to Jellyfin account links.
const DISCORD_PLUGIN_GUID = '359a7d2a-1c54-4e70-abbb-01bc73f098cf';
const DISCORD_API_URL = 'https://discord.com/api/v10';
const DISCORD_TIMEOUT = 10000;

const STATE_COOKIE = 'discord_auth_state';
const STATE_MAX_AGE = 10 * 60 * 1000;

interface DiscordPluginConfig {
  ClientId?: string;
  ClientSecret?: string;
  BotToken?: string;
  ServerId?: string;
  // Keyed by Jellyfin user ID
  DiscordUserData?: Record<string, { Id: string }>;
}

const callbackSchema = z.object({
  code: z.string().min(1),
  state: z.string().min(1),
});

const discordUserSchema = z.object({
  id: z.string().regex(/^\d+$/),
  username: z.string(),
  global_name: z.string().nullish(),
  avatar: z.string().nullish(),
  email: z.string().nullish(),
  verified: z.boolean().nullish(),
});

type DiscordUser = z.infer<typeof discordUserSchema>;

const discordAuthRoutes = Router();

function isDiscordAuthEnabled(): boolean {
  const { main, jellyfin } = getSettings();
  return (
    main.mediaServerType === MediaServerType.JELLYFIN &&
    main.mediaServerLogin &&
    jellyfin.enableDiscordAuth
  );
}

function getPluginConfig(): Promise<DiscordPluginConfig> {
  return new JellyfinAPI(
    getHostname(),
    getSettings().jellyfin.apiKey
  ).getPluginConfiguration<DiscordPluginConfig>(DISCORD_PLUGIN_GUID);
}

function getBaseUrl(req: Request): string {
  return (
    getSettings().main.applicationUrl?.replace(/\/+$/, '') ||
    `${req.protocol}://${req.get('host')}`
  );
}

// Must be registered as a redirect in the Discord developer portal
const getRedirectUri = (req: Request) => `${getBaseUrl(req)}/login`;

function getStateCookieOptions(req: Request) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: getBaseUrl(req).startsWith('https://'),
    path: req.baseUrl,
  };
}

async function fetchDiscordUser(
  { ClientId, ClientSecret }: DiscordPluginConfig,
  code: string,
  redirectUri: string
): Promise<DiscordUser> {
  const tokenResponse = await fetch(`${DISCORD_API_URL}/oauth2/token`, {
    method: 'POST',
    body: new URLSearchParams({
      client_id: ClientId ?? '',
      client_secret: ClientSecret ?? '',
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
    }),
    signal: AbortSignal.timeout(DISCORD_TIMEOUT),
  });
  if (!tokenResponse.ok) {
    throw new Error(
      `Discord rejected the authorization code (${tokenResponse.status})`
    );
  }
  const { access_token: accessToken } = await tokenResponse.json();

  const userResponse = await fetch(`${DISCORD_API_URL}/users/@me`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(DISCORD_TIMEOUT),
  });
  if (!userResponse.ok) {
    throw new Error(
      `Failed to fetch the Discord user profile (${userResponse.status})`
    );
  }
  return discordUserSchema.parse(await userResponse.json());
}

/** Server nickname when the plugin has a bot, otherwise the global name. */
async function getDisplayName(
  { BotToken, ServerId }: DiscordPluginConfig,
  discordUser: DiscordUser
): Promise<string> {
  const guildId = ServerId?.trim();
  if (BotToken && guildId) {
    try {
      const res = await fetch(
        `${DISCORD_API_URL}/guilds/${guildId}/members/${discordUser.id}`,
        {
          headers: { Authorization: `Bot ${BotToken}` },
          signal: AbortSignal.timeout(DISCORD_TIMEOUT),
        }
      );
      const nick = res.ok ? (await res.json()).nick : undefined;
      if (nick) {
        return nick;
      }
    } catch (e) {
      logger.debug('Could not fetch Discord server nickname', {
        label: 'Auth',
        errorMessage: e.message,
      });
    }
  }
  return discordUser.global_name || discordUser.username;
}

function getAvatarUrl({ id, avatar }: DiscordUser): string {
  if (avatar) {
    const ext = avatar.startsWith('a_') ? 'gif' : 'png';
    return `https://cdn.discordapp.com/avatars/${id}/${avatar}.${ext}?size=256`;
  }
  // https://discord.com/developers/docs/reference#image-formatting
  return `https://cdn.discordapp.com/embed/avatars/${(BigInt(id) >> 22n) % 6n}.png`;
}

/**
 * Emails are unique and receive password resets, so only use the Discord one
 * if Discord verified it and it is free. The fallback is what other Jellyfin
 * sign-ins use.
 */
async function getNewUserEmail(
  { email, verified }: DiscordUser,
  jellyfinUsername: string
): Promise<string> {
  if (
    email &&
    verified &&
    !(await getRepository(User).existsBy({ email: email.toLowerCase() }))
  ) {
    return email;
  }
  return jellyfinUsername;
}

discordAuthRoutes.get('/login', async (req, res, next) => {
  if (!isDiscordAuthEnabled()) {
    return next({ status: 403, message: 'Discord sign-in is disabled.' });
  }

  try {
    const { ClientId } = await getPluginConfig();
    if (!ClientId) {
      throw new Error('The plugin has no Client ID configured');
    }

    const state = randomBytes(32).toString('hex');
    res.cookie(STATE_COOKIE, state, {
      ...getStateCookieOptions(req),
      maxAge: STATE_MAX_AGE,
    });

    const params = new URLSearchParams({
      response_type: 'code',
      client_id: ClientId,
      scope: 'identify email',
      redirect_uri: getRedirectUri(req),
      state,
      prompt: 'consent',
    });
    return res.redirect(`https://discord.com/oauth2/authorize?${params}`);
  } catch (e) {
    logger.error('Failed to read the Discord plugin settings from Jellyfin', {
      label: 'Auth',
      errorMessage: e.message,
      status: e.response?.status,
    });
    // The browser navigates here directly, so show the error on a real page
    return res.redirect('/login?error=discord_unavailable');
  }
});

discordAuthRoutes.post('/', async (req, res, next) => {
  if (!isDiscordAuthEnabled()) {
    return next({ status: 403, message: 'Discord sign-in is disabled.' });
  }

  // The state ties the callback to the browser that started the sign-in
  const expectedState = req.cookies?.[STATE_COOKIE];
  res.clearCookie(STATE_COOKIE, getStateCookieOptions(req));
  const body = callbackSchema.safeParse(req.body);
  if (!body.success || body.data.state !== expectedState) {
    logger.warn('Failed Discord sign-in: invalid or expired state', {
      label: 'Auth',
      ip: req.ip,
    });
    return next({
      status: 400,
      message: 'Invalid or expired Discord sign-in.',
    });
  }

  const denyAccess = (reason: string, details: Record<string, unknown>) => {
    logger.warn(`Failed Discord sign-in: ${reason}`, {
      label: 'Auth',
      ip: req.ip,
      ...details,
    });
    return next({ status: 403, message: 'Access denied.' });
  };

  try {
    const settings = getSettings();
    const userRepository = getRepository(User);
    const pluginConfig = await getPluginConfig();
    const discordUser = await fetchDiscordUser(
      pluginConfig,
      body.data.code,
      getRedirectUri(req)
    );
    const discordId = discordUser.id;

    const linkedUserId = Object.entries(
      pluginConfig.DiscordUserData ?? {}
    ).find(([, linked]) => linked.Id === discordId)?.[0];
    if (!linkedUserId) {
      return denyAccess('Discord account not linked to a Jellyfin user', {
        discordId,
      });
    }

    const jellyfinClient = new JellyfinAPI(
      getHostname(),
      settings.jellyfin.apiKey
    );
    jellyfinClient.setUserId(linkedUserId);

    let jellyfinUser: JellyfinUserResponse;
    try {
      jellyfinUser = await jellyfinClient.getUser();
    } catch {
      return denyAccess('could not fetch Jellyfin user', {
        discordId,
        jellyfinUserId: linkedUserId,
      });
    }

    const jellyfinDetails = {
      jellyfinUserId: jellyfinUser.Id,
      jellyfinUsername: jellyfinUser.Name,
    };
    if (jellyfinUser.Policy.IsDisabled) {
      return denyAccess('Jellyfin user is disabled', jellyfinDetails);
    }

    let user = await userRepository.findOne({
      where: { jellyfinUserId: jellyfinUser.Id },
    });

    if (!user) {
      if (!settings.main.newPlexLogin) {
        return denyAccess('unimported Jellyfin user', jellyfinDetails);
      }

      logger.info('Discord sign-in from new user; creating new Seerr user', {
        label: 'Auth',
        ip: req.ip,
        ...jellyfinDetails,
      });
      user = new User({
        email: await getNewUserEmail(discordUser, jellyfinUser.Name),
        jellyfinUsername: jellyfinUser.Name,
        jellyfinUserId: jellyfinUser.Id,
        permissions: settings.main.defaultPermissions,
        userType: UserType.JELLYFIN,
      });
    }

    // Admin rights follow Jellyfin, except for the owner who always keeps them
    const isJellyfinAdmin = jellyfinUser.Policy.IsAdministrator;
    if (
      user.id !== 1 &&
      isJellyfinAdmin !== user.hasPermission(Permission.ADMIN)
    ) {
      user.permissions = isJellyfinAdmin
        ? Permission.ADMIN
        : settings.main.defaultPermissions;
      logger.info(
        `Discord sign-in: ${isJellyfinAdmin ? 'granted' : 'removed'} admin rights to match Jellyfin`,
        { label: 'Auth', userId: user.id, ...jellyfinDetails }
      );
    }

    // Sync display name and avatar from Discord on every login
    user.username = await getDisplayName(pluginConfig, discordUser);
    user.avatar = getAvatarUrl(discordUser);
    await userRepository.save(user);

    if (req.session) {
      req.session.userId = user.id;
    }

    logger.info('Successful Discord sign-in', {
      label: 'Auth',
      ip: req.ip,
      userId: user.id,
      discordId,
      ...jellyfinDetails,
    });

    return res.status(200).json(user.filter() ?? {});
  } catch (e) {
    logger.error('Something went wrong authenticating with Discord', {
      label: 'Auth',
      errorMessage: e.message,
      ip: req.ip,
    });
    return next({
      status: 500,
      message: 'Unable to authenticate with Discord.',
    });
  }
});

export default discordAuthRoutes;
