-- Ads are now read from TWO ad accounts: act_993053423296349 "SW" (FlyTech's)
-- and act_28858447950500592 "SW In-House" (the in-house campaign, December
-- 2026). `account_id` says which one an ad lives in, so the Marketing page's
-- Ads Manager link opens the right account. Every row cached before this was
-- read from FlyTech's account, the only one there was.
alter table meta_ads add column if not exists account_id text;
update meta_ads set account_id = 'act_993053423296349' where account_id is null;
