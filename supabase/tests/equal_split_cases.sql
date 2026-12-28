-- splitEqually() results that SQL equal_split() must reproduce, including the
-- totals where double and exact arithmetic disagree (17.40 / 4, 23 / 5 ...).
-- Read by supabase/tests/merge_smoke.sql and tests/utils/equal-split-cases.test.ts.
-- total, people, currency, first person, everyone else
INSERT INTO equal_split_cases VALUES
(1000, 4, 'JPY', 250, 250),
(1000, 3, 'JPY', 334, 333),
(1001, 4, 'KRW', 251, 250),
(1, 3, 'VND', 1, 0),
(100000000, 7, 'VND', 14285716, 14285714),
(17.4, 4, 'TWD', 4.38, 4.34),
(23, 5, 'TWD', 4.64, 4.59),
(0.87, 3, 'TWD', 0.31, 0.28),
(0.21, 3, 'USD', 0.09, 0.06),
(1.16, 4, 'EUR', 0.32, 0.28),
(8.7, 2, 'TWD', 4.36, 4.34),
(100, 3, 'TWD', 33.34, 33.33),
(0.01, 3, 'HKD', 0.01, 0),
(1000, 1, 'TWD', 1000, 1000),
(9999999999.99, 7, 'THB', 1428571428.57, 1428571428.57),
(23, 5, 'JPY', 7, 4),
(57.99, 6, 'GBP', 9.69, 9.66),
(1234.56, 9, 'CNY', 137.2, 137.17);
