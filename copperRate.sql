-- copperRate.sql - Copper Rates and Actual Cost                                              22-Dec-2026
-- Run once on the laptop and once on MilesWeb:   USE hayat;   source E:/hayatApi/copperRate.sql
-- Safe to run again. Nothing existing is changed.

CREATE TABLE IF NOT EXISTS copper_rate (
  RATE_DATE       DATE          NOT NULL,
  USD_TON         DECIMAL(10,2) NOT NULL,
  USD_AED         DECIMAL(8,4)  NOT NULL DEFAULT 3.6725,
  PREMIUM         DECIMAL(8,3)  NOT NULL DEFAULT 0,
  SOURCE          CHAR(1)       NOT NULL DEFAULT 'M' COMMENT 'L LME, S market price, M typed, A average of the month',
  FETCHED_ON      DATETIME      NULL,
  CREATED_BY      VARCHAR(30)   NULL,
  CREATED_ON      DATETIME      NULL,
  LAST_EDITED_BY  VARCHAR(30)   NULL,
  LAST_EDITED_ON  DATETIME      NULL,
  srno_row_id     BIGINT        NOT NULL AUTO_INCREMENT,
  PRIMARY KEY (RATE_DATE, SOURCE),
  UNIQUE KEY uk_copper_rate_row (srno_row_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS copper_item (
  ITEM_CODE       VARCHAR(20)   NOT NULL,
  KG_PER_UNIT     DECIMAL(12,4) NOT NULL DEFAULT 1 COMMENT '1 when the item is bought in kg',
  CREATED_BY      VARCHAR(30)   NULL,
  CREATED_ON      DATETIME      NULL,
  LAST_EDITED_BY  VARCHAR(30)   NULL,
  LAST_EDITED_ON  DATETIME      NULL,
  srno_row_id     BIGINT        NOT NULL AUTO_INCREMENT,
  PRIMARY KEY (ITEM_CODE),
  UNIQUE KEY uk_copper_item_row (srno_row_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS copper_fetch_log (
  srno_row_id     BIGINT        NOT NULL AUTO_INCREMENT,
  REQ_ON          DATETIME      NOT NULL,
  KIND            CHAR(1)       NOT NULL COMMENT 'A automatic, B button',
  OK              CHAR(1)       NOT NULL DEFAULT 'N',
  MESSAGE         VARCHAR(200)  NULL,
  PRIMARY KEY (srno_row_id),
  KEY ix_copper_fetch_log (REQ_ON)
) ENGINE=InnoDB;

-- LME cash copper, average of each month of 2026 (published figures, meltvalue.com, read 22-Dec-2026).
-- Used only for purchases of days that have no daily rate.
INSERT IGNORE INTO copper_rate (RATE_DATE, USD_TON, SOURCE, CREATED_BY, CREATED_ON) VALUES ('2026-01-01',13114.78,'A','SETUP',NOW()),('2026-02-01',12967.83,'A','SETUP',NOW()),('2026-03-01',12498.98,'A','SETUP',NOW()),('2026-04-01',12838.73,'A','SETUP',NOW()),('2026-05-01',13541.14,'A','SETUP',NOW()),('2026-06-01',13560.14,'A','SETUP',NOW()),('2026-07-01',13525.17,'A','SETUP',NOW()),('2026-08-01',14353.40,'A','SETUP',NOW()),('2026-09-01',14480.69,'A','SETUP',NOW()),('2026-10-01',14518.69,'A','SETUP',NOW()),('2026-11-01',13151.21,'A','SETUP',NOW());

-- LME cash copper, daily, 1 to 21 December 2026 (same source)
INSERT IGNORE INTO copper_rate (RATE_DATE, USD_TON, SOURCE, CREATED_BY, CREATED_ON) SELECT * FROM (SELECT DATE('2026-12-01') AS d,12292.00 AS u,'L' AS s,'SETUP' AS b,NOW() AS o UNION ALL SELECT '2026-12-02',12296.50,'L','SETUP',NOW() UNION ALL SELECT '2026-12-03',12276.50,'L','SETUP',NOW() UNION ALL SELECT '2026-12-04',12106.50,'L','SETUP',NOW() UNION ALL SELECT '2026-12-07',12075.50,'L','SETUP',NOW() UNION ALL SELECT '2026-12-08',12095.50,'L','SETUP',NOW() UNION ALL SELECT '2026-12-09',12195.00,'L','SETUP',NOW() UNION ALL SELECT '2026-12-10',12270.00,'L','SETUP',NOW() UNION ALL SELECT '2026-12-11',12007.00,'L','SETUP',NOW() UNION ALL SELECT '2026-12-14',11696.00,'L','SETUP',NOW() UNION ALL SELECT '2026-12-15',11510.50,'L','SETUP',NOW() UNION ALL SELECT '2026-12-16',11637.00,'L','SETUP',NOW() UNION ALL SELECT '2026-12-17',11892.50,'L','SETUP',NOW() UNION ALL SELECT '2026-12-18',11866.00,'L','SETUP',NOW() UNION ALL SELECT '2026-12-21',11961.00,'L','SETUP',NOW()) x WHERE NOT EXISTS (SELECT 1 FROM copper_rate c WHERE c.SOURCE <> 'A');

SELECT SOURCE, COUNT(*) AS RATES, MIN(RATE_DATE) AS FROM_DATE, MAX(RATE_DATE) AS TO_DATE FROM copper_rate GROUP BY SOURCE;
