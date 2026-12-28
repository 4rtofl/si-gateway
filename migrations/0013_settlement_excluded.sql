-- sigw キーに「Daichoo の精算に含めない」を足す。docs/design.md「3.2 sigw キーの設定」「6. 精算」
-- 1 なら、この sigw キーの使用量は、月ごとの精算で合計に入れず、Daichoo の台帳にも書かない。
-- 使用量の記録と、月の上限額の判定は、今までどおり。
-- 精算するときの値で決まる(呼び出しごとには持たない)。削除した sigw キーも行は残るので、削除したあとの精算でも効く。
-- 列を足すだけなので、表は作り直さない
ALTER TABLE sigw_keys ADD COLUMN settlement_excluded INTEGER NOT NULL DEFAULT 0;
