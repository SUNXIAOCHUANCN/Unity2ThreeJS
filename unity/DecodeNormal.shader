Shader "Hidden/Unity2ThreeJS/DecodeNormal"
{
    Properties { _MainTex ("Texture", 2D) = "bump" {} _Packed ("Imported normal map", Float) = 1 }
    SubShader
    {
        Cull Off ZWrite Off ZTest Always
        Pass
        {
            CGPROGRAM
            #pragma vertex vert_img
            #pragma fragment frag
            #include "UnityCG.cginc"
            sampler2D _MainTex;
            float _Packed;
            float4 frag(v2f_img input) : SV_Target
            {
                float4 sampleValue = tex2D(_MainTex, input.uv);
                // Uses Unity's platform-aware RGB / AG / BC5 normal decoding.
                float3 normal = _Packed > 0.5 ? UnpackNormal(sampleValue) : sampleValue.xyz * 2 - 1;
                // V is reflected on export; keep the reconstructed world-space normal unchanged.
                normal.y = -normal.y;
                return float4(normalize(normal) * 0.5 + 0.5, 1);
            }
            ENDCG
        }
    }
}
