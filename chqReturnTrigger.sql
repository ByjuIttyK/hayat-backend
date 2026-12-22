DROP TRIGGER IF EXISTS trg_tran_acc_rcq_del;
DROP TRIGGER IF EXISTS trg_tran_acc_rcq_upd;

DELIMITER $$

CREATE TRIGGER trg_tran_acc_rcq_del BEFORE DELETE ON tran_acc
FOR EACH ROW
BEGIN
  DECLARE v_no VARCHAR(10) DEFAULT NULL;
  DECLARE v_msg VARCHAR(128);
  IF OLD.TRAN_TYPE IN ('01', '03') THEN
    SELECT MAX(h.RCQ_NO) INTO v_no FROM chq_return_hdr h
     WHERE h.STATUS IN ('A', 'C') AND h.RV_TYPE = CONVERT(OLD.TRAN_TYPE USING utf8mb4) COLLATE utf8mb4_bin
       AND h.RV_NO = CONVERT(OLD.VCHR_NO USING utf8mb4) COLLATE utf8mb4_bin;
    IF v_no IS NOT NULL THEN
      SET v_msg = CONCAT('This R.V has a returned cheque (', v_no, '). Revoke the return first.');
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = v_msg;
    END IF;
  END IF;
END$$

CREATE TRIGGER trg_tran_acc_rcq_upd BEFORE UPDATE ON tran_acc
FOR EACH ROW
BEGIN
  DECLARE v_no VARCHAR(10) DEFAULT NULL;
  DECLARE v_msg VARCHAR(128);
  IF OLD.TRAN_TYPE IN ('01', '03')
     AND NOT (OLD.AMOUNT <=> NEW.AMOUNT AND OLD.ACC_CODE <=> NEW.ACC_CODE AND OLD.DB_CR <=> NEW.DB_CR
              AND OLD.DATTE <=> NEW.DATTE AND OLD.VCHR_NO <=> NEW.VCHR_NO AND OLD.TRAN_TYPE <=> NEW.TRAN_TYPE) THEN
    SELECT MAX(h.RCQ_NO) INTO v_no FROM chq_return_hdr h
     WHERE h.STATUS IN ('A', 'C') AND h.RV_TYPE = CONVERT(OLD.TRAN_TYPE USING utf8mb4) COLLATE utf8mb4_bin
       AND h.RV_NO = CONVERT(OLD.VCHR_NO USING utf8mb4) COLLATE utf8mb4_bin;
    IF v_no IS NOT NULL THEN
      SET v_msg = CONCAT('This R.V has a returned cheque (', v_no, '). Revoke the return first.');
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = v_msg;
    END IF;
  END IF;
END$$

DELIMITER ;

SHOW TRIGGERS LIKE 'tran_acc';
