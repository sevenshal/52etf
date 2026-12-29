/* AutoUI THS Client - Selectors verified on MED-AL00 / 同花顺 com.hexin.plat.android (国盛证券). */
(function (root) {
  'use strict';

  function makeSelectors(pkg) {
    var PKG = pkg || 'com.hexin.plat.android';
    var RID = PKG + ':id/';

    function sideLabel(side) {
      return side === 'BUY' ? '买入' : '卖出';
    }

    return {
      PKG: PKG,
      RID: RID,
      code: { resourceId: RID + 'auto_stockcode', package: PKG },
      name: { resourceId: RID + 'stockname', package: PKG },
      qty: { class: 'EditText', parent: { resourceId: RID + 'stockvolume' }, package: PKG },
      price: { class: 'EditText', parent: { resourceId: RID + 'stockprice' }, package: PKG },
      could: { resourceId: RID + 'couldbuy', package: PKG },
      five: { resourceId: RID + 'five_buy_sale', package: PKG },
      // Top navigation bar buttons on order pages (buy/sell/cancel/position/query share id btn).
      topTab: function (side) {
        return { resourceId: RID + 'btn', text: '^' + sideLabel(side) + '$', clickable: true, package: PKG };
      },
      topTabText: function (text) {
        return { resourceId: RID + 'btn', text: '^' + text + '$', clickable: true, package: PKG };
      },
      // Menu entries on trade home page (TextView not clickable -> tap center gesture).
      menuEntry: function (side) {
        return { resourceId: side === 'BUY' ? RID + 'menu_buy_text' : RID + 'menu_sale_text', package: PKG };
      },
      // Bottom trade tab (RelativeLayout with desc=交易 clickable, plus inner TextView title).
      bottomTradeTab: { contentDescription: '^交易$', clickable: true, package: PKG },
      bottomTradeText: { text: '^交易$', package: PKG },
      sideLabel: sideLabel,
      submitButton: function (side) {
        return { text: side === 'BUY' ? '^买\\s*入$' : '^卖\\s*出$', clickable: true, package: PKG };
      },
      // Pre-submit confirmation dialog (window with dialog_title 委托买入确认/委托卖出确认)
      dialog: {
        title: { resourceId: RID + 'dialog_title', package: PKG },
        codeValue: { resourceId: RID + 'stock_code_value', package: PKG },
        nameValue: { resourceId: RID + 'stock_name_value', package: PKG },
        qtyValue: { resourceId: RID + 'number_value', package: PKG },
        priceValue: { resourceId: RID + 'price_value', package: PKG },
        confirmOk: { resourceId: RID + 'ok_btn', clickable: true, package: PKG },
        confirmCancel: { resourceId: RID + 'cancel_btn', clickable: true, package: PKG }
      },
      // Result / system info dialog (prompt_content + ok_btn 确定)
      promptContent: { resourceId: RID + 'prompt_content', package: PKG },
      okBtn: { resourceId: RID + 'ok_btn', clickable: true, package: PKG },
      cancelBtn: { resourceId: RID + 'cancel_btn', clickable: true, package: PKG },
      // Buy/sell form bottom lists
      weituoTab: { resourceId: RID + 'weituo', package: PKG },
      chicangTab: { resourceId: RID + 'chicang', package: PKG },
      chengjiaoTab: { resourceId: RID + 'chengjiao', package: PKG },
      chedanBtn: { resourceId: RID + 'chedan', package: PKG }
    };
  }

  var api = { makeSelectors: makeSelectors, escapeRegExp: function (s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); } };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ThsSelectors = api;
})(typeof window !== 'undefined' ? window : this);
