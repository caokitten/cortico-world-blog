/**
 * 「个人博客 · 小鱼的窝」World 扩展入口。
 */
import { readFileSync } from 'node:fs';
import type { WorldDefinition, WorldDescribe } from 'cortico/world.ts';
import { BLOG_ID, defaultConfig } from './config.ts';
import { BlogWorld } from './world.ts';

const DESCRIBE: WorldDescribe = JSON.parse(
  readFileSync(new URL('../describe.json', import.meta.url), 'utf8'),
);

export const definition: WorldDefinition = {
  id: BLOG_ID,
  label: '个人博客 · 小鱼的窝',
  describe: DESCRIBE,
  defaults: () => defaultConfig() as any,
  create: (ctx: any) => new BlogWorld(ctx) as any,
};

export default definition;
