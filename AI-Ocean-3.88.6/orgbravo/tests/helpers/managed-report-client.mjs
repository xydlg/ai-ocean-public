import assert from 'node:assert/strict';

const versions={
  standard:{daily:'STD_BASIC_DATA',material:'STD_MATERIAL_DATA',adId:'cdp_project_id',label:'项目 ID',
    totals:{spendFen:4500,impressions:2000,clicks:42,conversions:13}},
  marketing:{daily:'BASIC_DATA',material:'MATERIAL_DATA',adId:'cdp_promotion_id',label:'单元 ID',
    totals:{spendFen:9200,impressions:4400,clicks:95,conversions:27}},
};

// Responses use the same account, day, topic and ID dimensions as the reporting service.
// Both editions deliberately return the same numeric ID for different kinds of object.
export function managedReportClient({accountId,projectId,clock=Date.now}) {
  const calls=[];
  function record(id,edition,level) {
    assert.equal(id,accountId);
    assert.ok(Object.hasOwn(versions,edition));
    calls.push({accountId:id,edition,level,at:clock()});
    return versions[edition];
  }
  return {
    calls,
    async accountAccess(id,{signal}={}) {
      signal?.throwIfAborted();
      return id===accountId?'authorized':'revoked';
    },
    async readReportRange(id,startDate,endDate,{edition,signal}) {
      signal?.throwIfAborted();
      assert.equal(startDate,endDate);
      const {daily,totals}=record(id,edition,'daily');
      return {source:'oceanengine-api',advertiserId:id,startDate,endDate,edition,dataTopic:daily,
        days:[{date:startDate,...totals}],totals:{...totals}};
    },
    async readReportDetails({advertiserId,startDate,endDate,edition,level,page},{signal}) {
      signal?.throwIfAborted();
      assert.equal(startDate,endDate);
      assert.equal(page,1);
      assert.ok(['ad','material'].includes(level));
      const {adId,label,daily,material,totals}=record(advertiserId,edition,level);
      const ad=level==='ad';
      const idField=ad?adId:'material_id';
      const rows=ad?[{id:projectId,name:edition==='standard'?'测试智擎项目':'测试标准版单元',...totals}]:[];
      return {source:'oceanengine-api',advertiserId,startDate,endDate,level,page,pageSize:20,
        dataTopic:ad?daily:material,idField,idLabel:ad?label:'素材 ID',sortField:idField,total:rows.length,rows};
    },
  };
}
