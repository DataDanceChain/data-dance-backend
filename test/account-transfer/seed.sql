-- Synthetic only. Refuse an existing database, a TCP connection or an unexpected role.
BEGIN;
DO $$
BEGIN
  IF current_database() <> 'ddc_transfer_test' OR current_user <> 'ddc_fixture'
     OR inet_server_addr() IS NOT NULL OR current_setting('listen_addresses') <> ''
     OR EXISTS (SELECT 1 FROM "User") THEN
    RAISE EXCEPTION 'Expected an empty private DDC fixture';
  END IF;
END $$;

DO $$
DECLARE
  src constant text := '11111111-1111-4111-8111-111111111111';
  dst constant text := '22222222-2222-4222-8222-222222222222';
  parent_id constant text := '33333333-3333-4333-8333-333333333333';
  child_id constant text := '44444444-4444-4444-8444-444444444444';
  base constant timestamp := timestamp '2024-01-01';
  old_wallet constant text := '0x' || repeat('1', 40);
  new_wallet constant text := '0x' || repeat('2', 40);
  sources constant text[] := ARRAY['airbnb','airbnb','amazon','booking','luma','x'];
  account text;
  prefix text;
BEGIN
  INSERT INTO "User" (id,email,name,"walletAddress","authType","referralCode","totalPoints",
                      "web3authVerifier","web3authVerifierId","web3authLinkedAt","createdAt","updatedAt")
  VALUES (src,'old@example.invalid','Source',old_wallet,'web3auth','SRC',37.38,'fixture-google','old@example.invalid',base,base,base),
         (dst,'new@example.invalid','Target',new_wallet,'web3auth','DST',5,'fixture-apple','apple-synthetic',base,base,base);
  INSERT INTO "User" (id,email,"referralCode","updatedAt")
  VALUES (parent_id,'parent@example.invalid','PARENT',base),(child_id,'child@example.invalid','CHILD',base);
  INSERT INTO "Referral" (id,"inviterId","inviteeId",code,"updatedAt")
  VALUES ('inbound',parent_id,src,'PARENT',base),('outbound',src,child_id,'SRC',base);
  INSERT INTO "UserProfile" (id,"userId",language,"updatedAt")
  VALUES ('profile-old',src,'zh-TW',base),('profile-new',dst,'en',base);
  INSERT INTO "LifeContextSettings" ("userId","aboutMe","updatedAt")
  VALUES (src,'source preferences',base),(dst,'target preferences',base);
  INSERT INTO "DataLicenceConsent" ("userId","policyVersion","updatedAt") VALUES (src,'fixture',base);
  INSERT INTO "Web3AuthNetworkRebindRun" (id,"backupTable","fromNetwork","toNetwork","accountCount")
  VALUES ('fixture-rebind','fixture_only','sapphire_devnet','sapphire_mainnet',1);
  INSERT INTO "Web3AuthNetworkRebind" ("userId","runId","fromNetwork","toNetwork","oldAddress","newAddress",
      "walletPolicy",evidence,status,"reboundAt")
  VALUES (src,'fixture-rebind','sapphire_devnet','sapphire_mainnet','0x'||repeat('9',40),old_wallet,
          'replace','devnet_pair','rebound',base);

  INSERT INTO "Award" (id,title,description,"updatedAt")
  VALUES ('daily','Daily tasks','Synthetic',base),('welcome','New user','Synthetic',base);
  INSERT INTO "Task" (id,"awardId",title,"claimLimit",points,"updatedAt")
  SELECT 'task-'||i,CASE WHEN i<=4 THEN 'welcome' ELSE 'daily' END,
         CASE i WHEN 1 THEN 'Welcome Bonus' WHEN 5 THEN 'Daily Check-in'
                WHEN 6 THEN 'Daily Upload Bonus' WHEN 7 THEN 'Open Rewards Hub' ELSE 'Synthetic task' END,
         CASE WHEN i<=4 THEN 1 END,CASE i WHEN 1 THEN 5 WHEN 6 THEN 3 WHEN 7 THEN 2 ELSE 1 END,base
  FROM generate_series(1,8) AS i;
  UPDATE "Task" SET metadata='{"recurring":"DAILY"}' WHERE id IN ('task-5','task-6','task-7');
  INSERT INTO "UserAward" (id,"userId","awardId","updatedAt")
  VALUES ('award-old',src,'daily',base),('award-new',dst,'welcome',base);

  FOREACH account IN ARRAY ARRAY[src,dst] LOOP
    prefix := CASE WHEN account=src THEN 'old-' ELSE 'new-' END;
    INSERT INTO "UserTask" (id,"userId","taskId",claimed,"claimRecords",status,"updatedAt")
    SELECT prefix||'task-'||i,account,'task-'||i,account=dst AND i=1,
           CASE WHEN account=dst AND i=1 THEN ARRAY[base] ELSE ARRAY[]::timestamp[] END,
           CASE WHEN account=dst AND i=1 THEN 'LIVE' ELSE 'LOCKED' END::"AwardStatus",base
    FROM generate_series(1,CASE WHEN account=src THEN 8 ELSE 4 END) AS i;
    -- Three visits overlap. The rest should survive an incremental merge.
    INSERT INTO "UserDailyEvent" (id,"userId",type,day)
    SELECT prefix||'visit-'||i,account,'REWARDS_HUB_VISIT',base+i*interval '1 day'
    FROM generate_series(CASE WHEN account=src THEN 1 ELSE 41 END,CASE WHEN account=src THEN 43 ELSE 46 END) i;
    INSERT INTO "UserDailyEvent" (id,"userId",type,day)
    SELECT prefix||'check-'||i,account,'CHECK_IN',base+i*interval '1 day'
    FROM generate_series(CASE WHEN account=src THEN 1 ELSE 5 END,CASE WHEN account=src THEN 4 ELSE 6 END) i;
    INSERT INTO "CrawlerTask" (id,"taskId",title,source,"recordCount","userId","updatedAt")
    SELECT prefix||'crawl-'||i,'template-'||i,'Synthetic '||i,sources[i],CASE WHEN i=6 THEN 9 ELSE 0 END,account,base
    FROM generate_series(1,CASE WHEN account=src THEN 6 ELSE 5 END) i;
    -- Expired authorizations only. Real credentials and usable sessions never enter the fixture.
    INSERT INTO "OAuthAuthorization" (id,"clientId","redirectUri","codeChallenge","codeChallengeMethod",resource,scope,"userId","expiresAt","consumedAt")
    SELECT prefix||'auth-'||i,'fixture-client','https://partner.example.invalid/callback','unused','S256',
           'fixture','sso:identity',account,base,CASE WHEN i<=28 THEN base END
    FROM generate_series(1,CASE WHEN account=src THEN 30 ELSE 1 END) i;
    INSERT INTO "SsoTicket" (id,"ticketHash","userId","clientId","expiresAt","consumedAt")
    SELECT prefix||'ticket-'||i,prefix||'no-token-'||i,account,'fixture-client',base,base
    FROM generate_series(1,CASE WHEN account=src THEN 40 ELSE 5 END) i;
  END LOOP;
  UPDATE "UserTask" u SET "claimRecords"=ARRAY(
    SELECT base+i*interval '1 day' FROM generate_series(1,
      CASE u."taskId" WHEN 'task-5' THEN 4 WHEN 'task-6' THEN 1 ELSE 5 END) i)
    WHERE "userId"=src AND "taskId" IN ('task-5','task-6','task-7');
  INSERT INTO "CrawlerData" (id,source,type,"timestamp",metadata,payload,"taskId","userId","updatedAt","contentHash","sourceId")
  SELECT 'record-'||i,'x','fixture',base,'{}',jsonb_build_object('href','https://x.com/fixture/status/'||(1000000000000000000+i)::text),'old-crawl-6',src,base,
         'fixture-hash-'||i,'fixture-source-'||i FROM generate_series(1,9) i;

  INSERT INTO "Point" (id,"userId",amount,source,"sourceId","createdAt","updatedAt")
  SELECT 'check-'||i,src,1,'TASK_CLAIM','task-5',base+i*interval '1 day',base FROM generate_series(1,4) i
  UNION ALL SELECT 'visit-'||i,src,2,'TASK_CLAIM','task-7',base+i*interval '1 day',base FROM generate_series(1,5) i
  UNION ALL SELECT 'upline-'||i,src,CASE WHEN i=38 THEN 0.28 ELSE 0.30 END,'upline_reward','synthetic-'||i,base,base FROM generate_series(1,38) i
  UNION ALL SELECT 'upload',src,3,'TASK_CLAIM','task-6',base,base
  UNION ALL SELECT 'crawl',src,9,'crawler','old-crawl-6',base,base
  UNION ALL SELECT 'bonus',dst,5,'TASK_CLAIM','task-1',base,base;
END $$;
COMMIT;
