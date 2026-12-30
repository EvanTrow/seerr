import assert from 'node:assert/strict';
import { before, beforeEach, describe, it, mock } from 'node:test';

import JellyfinAPI from '@server/api/jellyfin';
import { MediaServerType } from '@server/constants/server';
import { UserType } from '@server/constants/user';
import { getRepository } from '@server/datasource';
import { User } from '@server/entity/User';
import { Permission } from '@server/lib/permissions';
import { getSettings } from '@server/lib/settings';
import logger from '@server/logger';
import { checkUser } from '@server/middleware/auth';
import { setupTestDb } from '@server/test/db';
import cookieParser from 'cookie-parser';
import type { Express } from 'express';
import express from 'express';
import session from 'express-session';
import request from 'supertest';
import authRoutes from './auth';

const DISCORD_ID = '175928847299117063';
// Plugin configuration keys are dashed GUIDs, Jellyfin's user IDs are not
const PLUGIN_USER_KEY = '0f0e0d0c-0b0a-0908-0706-050403020100';
const JELLYFIN_USER_ID = PLUGIN_USER_KEY.replace(/-/g, '');

const defaultPluginConfig = () => ({
  ClientId: 'client-id',
  ClientSecret: 'client-secret',
  BotToken: '',
  ServerId: '',
  DiscordUserData: {
    [PLUGIN_USER_KEY]: { Id: DISCORD_ID, Username: 'discorduser' },
  },
});

const defaultJellyfinUser = () => ({
  Id: JELLYFIN_USER_ID,
  Name: 'jellyfinuser',
  ServerId: 'server-1',
  ServerName: 'server',
  Configuration: { GroupedFolders: [] },
  Policy: { IsAdministrator: false, IsDisabled: false },
});

const defaultDiscordUser = () => ({
  id: DISCORD_ID,
  username: 'discorduser',
  global_name: 'Discord User' as string | null,
  avatar: 'abc123' as string | null,
  email: 'discorduser@seerr.dev' as string | null,
  verified: true,
});

const pluginConfigMock = mock.method(
  JellyfinAPI.prototype,
  'getPluginConfiguration',
  async () => defaultPluginConfig()
);
const getUserMock = mock.method(JellyfinAPI.prototype, 'getUser', async () =>
  defaultJellyfinUser()
);

let discordUser: ReturnType<typeof defaultDiscordUser>;
let tokenStatus: number;
const fetchMock = mock.method(globalThis, 'fetch', async (url: string) => {
  if (url.endsWith('/oauth2/token')) {
    return Response.json({ access_token: 'token' }, { status: tokenStatus });
  }
  if (url.endsWith('/users/@me')) {
    return Response.json(discordUser);
  }
  if (url.includes('/guilds/')) {
    return Response.json({ nick: 'Server Nickname' });
  }
  throw new Error(`Unexpected request to ${url}`);
});

let app: Express;

before(() => {
  app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use(
    session({ secret: 'test-secret', resave: false, saveUninitialized: false })
  );
  app.use(checkUser);
  app.use('/auth', authRoutes);
  app.use(
    (
      err: { status?: number; message?: string },
      _req: express.Request,
      res: express.Response,
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      _next: express.NextFunction
    ) => {
      res.status(err.status ?? 500).json({ message: err.message });
    }
  );
});

setupTestDb();

beforeEach(() => {
  const settings = getSettings();
  settings.main.mediaServerType = MediaServerType.JELLYFIN;
  settings.main.mediaServerLogin = true;
  settings.main.newPlexLogin = true;
  settings.main.applicationUrl = '';
  settings.jellyfin.ip = 'localhost';
  settings.jellyfin.enableDiscordAuth = true;
  discordUser = defaultDiscordUser();
  tokenStatus = 200;
  fetchMock.mock.resetCalls();
  pluginConfigMock.mock.mockImplementation(async () => defaultPluginConfig());
  getUserMock.mock.mockImplementation(async () => defaultJellyfinUser());
});

/** Runs the whole flow the way a browser does: redirect, then callback. */
async function signIn(agent = request.agent(app)) {
  const start = await agent.get('/auth/discord/login');
  assert.strictEqual(start.status, 302);
  const state = new URL(start.headers.location).searchParams.get('state');
  return agent.post('/auth/discord').send({ code: 'code', state });
}

async function createLinkedUser(init: Partial<User> = {}) {
  return getRepository(User).save(
    new User({
      email: 'linked@seerr.dev',
      jellyfinUsername: 'jellyfinuser',
      jellyfinUserId: JELLYFIN_USER_ID,
      permissions: Permission.REQUEST,
      avatar: '',
      userType: UserType.JELLYFIN,
      ...init,
    })
  );
}

const findUser = () =>
  getRepository(User).findOne({
    where: { jellyfinUserId: JELLYFIN_USER_ID },
    select: { id: true, email: true, password: true, avatar: true },
  });

describe('GET /auth/discord/login', () => {
  it('redirects to Discord with an unguessable state', async () => {
    getSettings().main.applicationUrl = 'https://seerr.example.com/';

    const states = new Set<string | null>();
    for (let i = 0; i < 2; i++) {
      const res = await request(app).get('/auth/discord/login');
      assert.strictEqual(res.status, 302);
      const url = new URL(res.headers.location);
      assert.strictEqual(url.origin, 'https://discord.com');
      assert.strictEqual(url.searchParams.get('client_id'), 'client-id');
      assert.strictEqual(
        url.searchParams.get('redirect_uri'),
        'https://seerr.example.com/login'
      );
      const cookie = res.headers['set-cookie']?.[0] ?? '';
      assert.match(cookie, /HttpOnly/);
      assert.match(cookie, /Secure/);
      assert.match(cookie, /SameSite=Lax/);
      states.add(url.searchParams.get('state'));
    }
    assert.strictEqual(states.size, 2);
  });

  it('returns to the login page when the plugin cannot be read', async () => {
    pluginConfigMock.mock.mockImplementation(async () => {
      throw new Error('404');
    });
    const res = await request(app).get('/auth/discord/login');
    assert.strictEqual(res.status, 302);
    assert.strictEqual(
      res.headers.location,
      '/login?error=discord_unavailable'
    );
  });

  it('returns 403 unless enabled on a Jellyfin server', async () => {
    const settings = getSettings();
    settings.jellyfin.enableDiscordAuth = false;
    for (const type of [
      MediaServerType.JELLYFIN,
      MediaServerType.NOT_CONFIGURED,
    ]) {
      settings.main.mediaServerType = type;
      const res = await request(app).get('/auth/discord/login');
      assert.strictEqual(res.status, 403);
    }
    settings.jellyfin.enableDiscordAuth = true;
    settings.main.mediaServerType = MediaServerType.EMBY;
    const res = await request(app).get('/auth/discord/login');
    assert.strictEqual(res.status, 403);
  });
});

describe('POST /auth/discord', () => {
  it('rejects a callback that this browser did not start', async () => {
    await createLinkedUser();
    for (const state of ['discord', undefined, '']) {
      const res = await request(app)
        .post('/auth/discord')
        .send({ code: 'code', state });
      assert.strictEqual(res.status, 400);
    }

    const agent = request.agent(app);
    await agent.get('/auth/discord/login');
    const res = await agent
      .post('/auth/discord')
      .send({ code: 'code', state: 'someone-elses-state' });
    assert.strictEqual(res.status, 400);
    assert.strictEqual(fetchMock.mock.callCount(), 0);
  });

  it('signs in a linked user and sets the session', async () => {
    const user = await createLinkedUser();
    const agent = request.agent(app);
    const infoMock = mock.method(logger, 'info');
    const res = await signIn(agent);
    infoMock.mock.restore();
    assert.strictEqual(res.status, 200);
    const logged = infoMock.mock.calls
      .map((call) => call.arguments as unknown[])
      .find(([message]) => message === 'Successful Discord sign-in');
    assert.strictEqual((logged?.[1] as { userId: number }).userId, user.id);
    assert.ok(!('password' in res.body));

    const me = await agent.get('/auth/me');
    assert.strictEqual(me.status, 200);
    assert.strictEqual(me.body.id, user.id);
    assert.strictEqual(me.body.displayName, 'Discord User');
  });

  it('creates a passwordless user on first sign-in', async () => {
    const res = await signIn();
    assert.strictEqual(res.status, 200);
    const user = await findUser();
    assert.strictEqual(user?.email, 'discorduser@seerr.dev');
    assert.ok(!user?.password);
    assert.match(user?.avatar ?? '', /^https:\/\/cdn\.discordapp\.com\//);
  });

  it('does not trust an unverified Discord email', async () => {
    discordUser.verified = false;
    assert.strictEqual((await signIn()).status, 200);
    assert.strictEqual((await findUser())?.email, 'jellyfinuser');
  });

  it('creates the user when the Discord email is already taken', async () => {
    await getRepository(User).save(
      new User({ email: 'discorduser@seerr.dev', avatar: '' })
    );
    assert.strictEqual((await signIn()).status, 200);
    assert.strictEqual((await findUser())?.email, 'jellyfinuser');
  });

  it('uses the correct default avatar', async () => {
    await createLinkedUser();
    discordUser.avatar = null;
    assert.strictEqual((await signIn()).status, 200);
    const index = (BigInt(DISCORD_ID) >> 22n) % 6n;
    assert.strictEqual(
      (await findUser())?.avatar,
      `https://cdn.discordapp.com/embed/avatars/${index}.png`
    );
  });

  it('prefers the server nickname when the plugin has a bot', async () => {
    await createLinkedUser();
    pluginConfigMock.mock.mockImplementation(async () => ({
      ...defaultPluginConfig(),
      BotToken: 'bot',
      ServerId: '1',
    }));
    const res = await signIn();
    assert.strictEqual(res.body.username, 'Server Nickname');
  });

  describe('admin rights', () => {
    const signInWith = async (IsAdministrator: boolean) => {
      getUserMock.mock.mockImplementation(async () => ({
        ...defaultJellyfinUser(),
        Policy: { IsAdministrator, IsDisabled: false },
      }));
      const res = await signIn();
      assert.strictEqual(res.status, 200);
      return res.body.permissions;
    };

    beforeEach(() => {
      getSettings().main.defaultPermissions = Permission.REQUEST;
    });

    it('are granted to Jellyfin admins', async () => {
      await createLinkedUser();
      assert.strictEqual(await signInWith(true), Permission.ADMIN);
    });

    it('are removed when the user is no longer a Jellyfin admin', async () => {
      await createLinkedUser({
        permissions: Permission.ADMIN | Permission.MANAGE_USERS,
      });
      assert.strictEqual(await signInWith(false), Permission.REQUEST);
    });

    it('are never removed from the owner', async () => {
      await getRepository(User).update(1, {
        jellyfinUserId: JELLYFIN_USER_ID,
        permissions: Permission.ADMIN,
      });
      assert.strictEqual(await signInWith(false), Permission.ADMIN);
    });

    it('do not affect other permissions of regular users', async () => {
      const permissions = Permission.REQUEST | Permission.MANAGE_ISSUES;
      await createLinkedUser({ permissions });
      assert.strictEqual(await signInWith(false), permissions);
    });
  });

  it('returns 403 for unlinked, disabled and unimported users', async () => {
    getSettings().main.newPlexLogin = false;
    assert.strictEqual((await signIn()).status, 403);

    await createLinkedUser();
    getUserMock.mock.mockImplementation(async () => ({
      ...defaultJellyfinUser(),
      Policy: { IsAdministrator: false, IsDisabled: true },
    }));
    assert.strictEqual((await signIn()).status, 403);

    discordUser.id = '1';
    assert.strictEqual((await signIn()).status, 403);
  });

  it('fails when Discord rejects the code', async () => {
    await createLinkedUser();
    tokenStatus = 400;
    assert.strictEqual((await signIn()).status, 500);
  });
});
